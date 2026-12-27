import type { FastifyInstance } from 'fastify';
import { authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';
import type { OrderService } from '../orders/service.js';
import { computeOrderEtaSeconds, type TrackingHub } from './hub.js';

export function registerTrackingRoutes(
  app: FastifyInstance,
  orderService: OrderService,
  geoStore: GeoStore,
  trackingHub: TrackingHub,
  config: AppConfig
): void {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time order status, rider location, and ETA updates via SSE',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret, true);
      const { id } = request.params as { id: string };
      const order = orderService.getOrderById(id);

      if (user.role === 'customer' && order.customer_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot track another customer order');
      }
      if (user.role === 'restaurant' && order.restaurant_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot track another restaurant order');
      }
      if (user.role === 'rider' && order.rider_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot track an order not assigned to you');
      }

      const riderLoc = order.rider_id ? geoStore.getLocation(order.rider_id) : null;
      const point = riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt } : null;

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      trackingHub.subscribe(id, res, {
        order_id: order.id,
        status: order.status,
        rider_id: order.rider_id,
        rider_location: point,
        eta_seconds: computeOrderEtaSeconds(order, point),
        updated_at: order.updated_at,
      });
    }
  );
}
