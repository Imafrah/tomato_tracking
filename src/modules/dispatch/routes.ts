import type { FastifyInstance } from 'fastify';
import { assertRole, authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import { AppError } from '../../utils/errors.js';
import type { OrderService } from '../orders/service.js';
import type { DispatchWorker } from './worker.js';

export function registerDispatchRoutes(
  app: FastifyInstance,
  worker: DispatchWorker,
  orderService: OrderService,
  config: AppConfig
): void {
  app.get(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'List active pending dispatch offers for a rider',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      assertRole(user, ['rider', 'admin']);

      const { id } = request.params as { id: string };
      if (user.role === 'rider' && user.actorId !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot view offers for another rider');
      }

      const offers = worker.getPendingOffersForRider(id);
      return reply.send({ offers });
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a dispatch offer (race-safe, enforces timeout and capacity)',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      assertRole(user, ['rider', 'admin']);

      const { id, offerId } = request.params as { id: string; offerId: string };
      if (user.role === 'rider' && user.actorId !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot accept offer for another rider');
      }

      const { order, offer } = worker.acceptOffer(id, offerId);
      return reply.send({
        accepted: true,
        offer_id: offer.id,
        order: orderService.formatOrder(order),
      });
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'Decline a dispatch offer and trigger re-dispatch to next nearest rider',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      assertRole(user, ['rider', 'admin']);

      const { id, offerId } = request.params as { id: string; offerId: string };
      if (user.role === 'rider' && user.actorId !== id) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot decline offer for another rider');
      }

      worker.declineOffer(id, offerId);
      return reply.send({ declined: true, offer_id: offerId });
    }
  );
}
