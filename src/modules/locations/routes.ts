import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertRole, authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/database.js';
import type { OrderRecord } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';
import { computeOrderEtaSeconds, type TrackingHub } from '../tracking/hub.js';
import type { GeoStore } from './geoStore.js';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  timestamp: z.number().optional(),
});

export function registerLocationRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  geoStore: GeoStore,
  trackingHub: TrackingHub,
  config: AppConfig
): void {
  app.post(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['Locations'],
        summary: 'Ingest rider GPS ping (high-frequency, 5s interval) and update live ETAs',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      assertRole(user, ['rider', 'admin']);

      const { id } = request.params as { id: string };
      if (user.role === 'rider' && user.actorId !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }

      const body = locationPingSchema.parse(request.body);
      const now = Date.now();

      let entry;
      try {
        entry = geoStore.updateLocation(id, body.lat, body.lng, now);
      } catch {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${id} not found`);
      }

      // Broadcast updated location and ETA to any live tracking subscribers for this rider's active orders
      const activeOrders = db.db
        .prepare(
          "SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')"
        )
        .all(id) as unknown as OrderRecord[];

      const point = { lat: entry.lat, lng: entry.lng, updated_at: entry.lastSeenAt };
      for (const order of activeOrders) {
        trackingHub.publish(order.id, 'tracking', {
          order_id: order.id,
          status: order.status,
          rider_id: id,
          rider_location: point,
          eta_seconds: computeOrderEtaSeconds(order, point),
          updated_at: now,
        });
      }

      return reply.send({
        ok: true,
        rider_id: id,
        lat: entry.lat,
        lng: entry.lng,
        is_online: entry.isOnline,
        last_seen_at: entry.lastSeenAt,
      });
    }
  );
}
