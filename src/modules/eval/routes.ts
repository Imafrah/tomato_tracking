import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword, signJwt } from '../../auth/jwt.js';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/database.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitter(base: number, maxDelta = 0.006): number {
  return base + (Math.random() * 2 - 1) * maxDelta;
}

export function registerEvalRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  geoStore: GeoStore,
  config: AppConfig
): void {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Seed test riders, restaurants, and customers near a coordinate (env-gated)',
      },
    },
    async (request, reply) => {
      if (!config.enableEvalHooks) {
        throw new AppError(403, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this deployment');
      }

      const body = evalActorsSchema.parse(request.body);
      const now = Date.now();
      const dummyHash = hashPassword('eval-test-password');

      const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurantsOut: Array<{ id: string; token: string }> = [];
      const customersOut: Array<{ id: string; token: string }> = [];

      const riderLocationsToSeed: Array<{ riderId: string; lat: number; lng: number }> = [];

      db.runInTransaction(() => {
        const insertUser = db.db.prepare(
          'INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const insertRider = db.db.prepare(
          'INSERT INTO riders (id, user_id, capacity, active_orders_count, is_online, last_lat, last_lng, last_seen_at) VALUES (?, ?, ?, 0, 1, ?, ?, ?)'
        );
        const insertRestaurant = db.db.prepare(
          'INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES (?, ?, ?, ?, ?)'
        );

        for (let i = 0; i < body.riders; i++) {
          const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
          const userId = `usr_rid_${suffix}`;
          const riderId = `rid_${suffix}`;
          const lat = jitter(body.near.lat);
          const lng = jitter(body.near.lng);

          insertUser.run(userId, `${riderId}@eval.tomato.local`, dummyHash, 'rider', `Eval Rider ${i + 1}`, now);
          insertRider.run(riderId, userId, body.rider_capacity, lat, lng, now);

          const token = signJwt({ sub: userId, role: 'rider', actorId: riderId }, config.jwtSecret);
          ridersOut.push({ id: riderId, token, capacity: body.rider_capacity });
          riderLocationsToSeed.push({ riderId, lat, lng });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
          const userId = `usr_rst_${suffix}`;
          const restaurantId = `rst_${suffix}`;
          const lat = jitter(body.near.lat, 0.004);
          const lng = jitter(body.near.lng, 0.004);

          insertUser.run(
            userId,
            `${restaurantId}@eval.tomato.local`,
            dummyHash,
            'restaurant',
            `Eval Restaurant ${i + 1}`,
            now
          );
          insertRestaurant.run(restaurantId, userId, `Eval Restaurant ${i + 1}`, lat, lng);

          const token = signJwt(
            { sub: userId, role: 'restaurant', actorId: restaurantId },
            config.jwtSecret
          );
          restaurantsOut.push({ id: restaurantId, token });
        }

        for (let i = 0; i < body.customers; i++) {
          const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
          const customerId = `usr_cus_${suffix}`;

          insertUser.run(
            customerId,
            `${customerId}@eval.tomato.local`,
            dummyHash,
            'customer',
            `Eval Customer ${i + 1}`,
            now
          );

          const token = signJwt(
            { sub: customerId, role: 'customer', actorId: customerId },
            config.jwtSecret
          );
          customersOut.push({ id: customerId, token });
        }
      });

      for (const item of riderLocationsToSeed) {
        geoStore.updateLocation(item.riderId, item.lat, item.lng, now);
      }

      return reply.code(201).send({
        riders: ridersOut,
        restaurants: restaurantsOut,
        customers: customersOut,
      });
    }
  );
}
