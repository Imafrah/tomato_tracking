import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertRole, authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import { AppError } from '../../utils/errors.js';
import type { OrderService } from './service.js';

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        quantity: z.number().int().min(1),
        price: z.number().min(0),
      })
    )
    .min(1),
  total: z.number().min(0).optional(),
  pickup: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  dropoff: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export function registerOrderRoutes(
  app: FastifyInstance,
  orderService: OrderService,
  config: AppConfig
): void {
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order idempotently (requires Idempotency-Key header)',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      assertRole(user, ['customer', 'admin']);

      const idempotencyKey = request.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
      }

      const body = createOrderSchema.parse(request.body);
      const { order, created } = orderService.createOrder(user.actorId, idempotencyKey.trim(), body);
      return reply.code(created ? 201 : 200).send(order);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status along the legal state machine',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      const { id } = request.params as { id: string };
      const body = updateStatusSchema.parse(request.body);

      const updated = orderService.transitionStatus(id, body.status, user.role, user.actorId);
      return reply.send(updated);
    }
  );

  app.get(
    '/api/orders/:id',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Fetch order details by ID',
      },
    },
    async (request, reply) => {
      const user = authenticateRequest(request, config.jwtSecret);
      const { id } = request.params as { id: string };
      const order = orderService.getOrderById(id);

      if (user.role === 'customer' && order.customer_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot view another customer order');
      }
      if (user.role === 'restaurant' && order.restaurant_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot view another restaurant order');
      }
      if (user.role === 'rider' && order.rider_id !== user.actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot view an order not assigned to you');
      }

      return reply.send(orderService.formatOrder(order));
    }
  );
}
