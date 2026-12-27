import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword, signJwt, verifyPassword } from '../../auth/jwt.js';
import { authenticateRequest } from '../../auth/middleware.js';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/database.js';
import type { UserRecord, UserRole } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  capacity: z.number().int().min(1).max(10).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function registerAuthRoutes(app: FastifyInstance, db: AppDatabase, config: AppConfig): void {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user (customer, restaurant, rider, or admin)',
      },
    },
    async (request, reply) => {
      const body = registerSchema.parse(request.body);
      const now = Date.now();
      const userId = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;

      const existing = db.db.prepare('SELECT id FROM users WHERE email = ?').get(body.email);
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }

      const passwordHash = hashPassword(body.password);
      let actorId = userId;

      db.runInTransaction(() => {
        db.db
          .prepare('INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(userId, body.email, passwordHash, body.role, body.name, now);

        if (body.role === 'rider') {
          actorId = `rid_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
          db.db
            .prepare('INSERT INTO riders (id, user_id, capacity, active_orders_count, is_online) VALUES (?, ?, ?, 0, 0)')
            .run(actorId, userId, body.capacity ?? 2);
        } else if (body.role === 'restaurant') {
          actorId = `rst_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
          db.db
            .prepare('INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES (?, ?, ?, ?, ?)')
            .run(actorId, userId, body.name, body.lat ?? 12.9716, body.lng ?? 77.5946);
        }
      });

      const token = signJwt({ sub: userId, role: body.role, actorId }, config.jwtSecret);
      return reply.code(201).send({
        user: { id: actorId, user_id: userId, email: body.email, role: body.role, name: body.name },
        token,
      });
    }
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and obtain a JWT token',
      },
    },
    async (request, reply) => {
      const body = loginSchema.parse(request.body);
      const user = db.db.prepare('SELECT * FROM users WHERE email = ?').get(body.email) as
        | UserRecord
        | undefined;

      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const actorId = resolveActorId(db, user.id, user.role);
      const token = signJwt({ sub: user.id, role: user.role, actorId }, config.jwtSecret);

      return reply.send({
        user: { id: actorId, user_id: user.id, email: user.email, role: user.role, name: user.name },
        token,
      });
    }
  );

  app.get(
    '/api/auth/me',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Get the currently authenticated actor',
      },
    },
    async (request, reply) => {
      const auth = authenticateRequest(request, config.jwtSecret);
      return reply.send({ user: auth });
    }
  );
}

function resolveActorId(db: AppDatabase, userId: string, role: UserRole): string {
  if (role === 'rider') {
    const row = db.db.prepare('SELECT id FROM riders WHERE user_id = ?').get(userId) as
      | { id: string }
      | undefined;
    return row?.id ?? userId;
  }
  if (role === 'restaurant') {
    const row = db.db.prepare('SELECT id FROM restaurants WHERE user_id = ?').get(userId) as
      | { id: string }
      | undefined;
    return row?.id ?? userId;
  }
  return userId;
}
