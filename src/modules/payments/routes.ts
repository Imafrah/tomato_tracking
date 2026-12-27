import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/database.js';
import type { OrderRecord } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';
import { computeOrderEtaSeconds, type TrackingHub } from '../tracking/hub.js';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().min(0),
  }),
});

declare module 'fastify' {
  interface FastifyRequest {
    rawBodyString?: string;
  }
}

function parseSignatureHeader(headerValue: string): { timestamp: number; v1: string } | null {
  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    if (part.startsWith('t=')) tStr = part.slice(2);
    if (part.startsWith('v1=')) v1 = part.slice(3);
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[a-fA-F0-9]+$/.test(v1)) {
    return null;
  }

  return { timestamp: Number(tStr), v1: v1.toLowerCase() };
}

export function registerPaymentRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  geoStore: GeoStore,
  trackingHub: TrackingHub,
  config: AppConfig
): void {
  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Process signed payment provider webhook (HMAC-SHA256, idempotent)',
      },
    },
    async (request, reply) => {
      const sigHeader = request.headers['x-signature'];
      if (typeof sigHeader !== 'string') {
        throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
      }

      const parsedSig = parseSignatureHeader(sigHeader);
      if (!parsedSig) {
        throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'Malformed X-Signature header');
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSec - parsedSig.timestamp) > 300) {
        throw new AppError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp outside 5-minute tolerance');
      }

      const rawBody = request.rawBodyString ?? JSON.stringify(request.body);
      const expectedHex = crypto
        .createHmac('sha256', config.paymentWebhookSecret)
        .update(`${parsedSig.timestamp}.${rawBody}`)
        .digest('hex')
        .toLowerCase();

      const providedBuf = Buffer.from(parsedSig.v1, 'utf8');
      const expectedBuf = Buffer.from(expectedHex, 'utf8');
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed');
      }

      const event = webhookSchema.parse(request.body);
      const now = Date.now();

      let duplicate = false;
      let updatedOrder: OrderRecord | null = null;

      db.runInTransaction(() => {
        const existingEvent = db.db
          .prepare('SELECT id FROM webhook_events WHERE id = ?')
          .get(event.id) as { id: string } | undefined;

        if (existingEvent) {
          duplicate = true;
          return;
        }

        const order = db.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(event.data.order_id) as OrderRecord | undefined;

        if (!order) {
          throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${event.data.order_id} not found`);
        }

        if (event.type === 'payment.succeeded') {
          if (event.data.amount + 0.01 < order.total) {
            throw new AppError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Paid amount is less than order total');
          }

          if (order.status === 'PLACED') {
            db.db
              .prepare(
                "UPDATE orders SET payment_status = 'PAID', status = 'ACCEPTED', accepted_at = ?, updated_at = ? WHERE id = ?"
              )
              .run(now, now, order.id);
            db.recordOrderEvent(
              order.id,
              'STATUS_CHANGED',
              { from: 'PLACED', to: 'ACCEPTED', reason: 'payment.succeeded', webhook_id: event.id },
              now
            );
          } else {
            db.db
              .prepare("UPDATE orders SET payment_status = 'PAID', updated_at = ? WHERE id = ?")
              .run(now, order.id);
          }

          db.recordOrderEvent(
            order.id,
            'PAYMENT_SUCCEEDED',
            { webhook_id: event.id, amount: event.data.amount },
            now
          );
        } else if (event.type === 'payment.failed') {
          db.db
            .prepare("UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?")
            .run(now, order.id);
          db.recordOrderEvent(
            order.id,
            'PAYMENT_FAILED',
            { webhook_id: event.id, amount: event.data.amount },
            now
          );
        }

        db.db
          .prepare('INSERT INTO webhook_events (id, event_type, order_id, processed_at) VALUES (?, ?, ?, ?)')
          .run(event.id, event.type, order.id, now);

        updatedOrder = db.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(order.id) as unknown as OrderRecord;
      });

      if (duplicate) {
        return reply.send({ received: true, idempotent: true, event_id: event.id });
      }

      if (updatedOrder) {
        const ord = updatedOrder as OrderRecord;
        const riderLoc = ord.rider_id ? geoStore.getLocation(ord.rider_id) : null;
        const point = riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt } : null;
        trackingHub.publish(ord.id, 'status', {
          order_id: ord.id,
          status: ord.status,
          rider_id: ord.rider_id,
          rider_location: point,
          eta_seconds: computeOrderEtaSeconds(ord, point),
          updated_at: now,
        });
      }

      return reply.send({
        received: true,
        idempotent: false,
        event_id: event.id,
        order_id: event.data.order_id,
      });
    }
  );
}
