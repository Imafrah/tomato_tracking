import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config.js';
import { AppDatabase } from './db/database.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { DispatchQueue } from './modules/dispatch/queue.js';
import { registerDispatchRoutes } from './modules/dispatch/routes.js';
import { DispatchWorker } from './modules/dispatch/worker.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { GeoStore } from './modules/locations/geoStore.js';
import { registerLocationRoutes } from './modules/locations/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { OrderService } from './modules/orders/service.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { TrackingHub } from './modules/tracking/hub.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { AppError } from './utils/errors.js';
import { computeSurgeMultiplier } from './utils/geo.js';

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  db: AppDatabase;
  geoStore: GeoStore;
  dispatchQueue: DispatchQueue;
  dispatchWorker: DispatchWorker;
  trackingHub: TrackingHub;
  orderService: OrderService;
  close: () => Promise<void>;
}

export async function buildApp(configOverrides: Partial<AppConfig> = {}): Promise<AppContext> {
  const config = loadConfig(configOverrides);
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  // Capture raw JSON body string for exact HMAC-SHA256 webhook signature verification
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    req.rawBodyString = raw;
    if (raw.trim().length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  await app.register(cors, { origin: true });

  await app.register(rateLimit, {
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    errorResponseBuilder: (_req, context) => ({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: `Rate limit exceeded. Retry in ${Math.ceil(context.ttl / 1000)}s.`,
      },
    }),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Real-time food delivery order dispatch, high-frequency rider tracking, signed payments, and grounded AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  // Consistent error handler across all routes
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send(err.toJSON());
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues,
        },
      });
    }
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    const statusCode = fastifyErr.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
    return reply.code(statusCode).send({
      error: {
        code: fastifyErr.code ?? 'INTERNAL_ERROR',
        message: fastifyErr.message ?? 'Unexpected server error',
      },
    });
  });

  const db = new AppDatabase(config.dbPath);
  const geoStore = new GeoStore(db, config.riderOfflineTtlMs);
  geoStore.startOfflineSweep(5000);

  const trackingHub = new TrackingHub();
  const dispatchQueue = new DispatchQueue();
  const dispatchWorker = new DispatchWorker(db, geoStore, dispatchQueue, trackingHub, {
    offerTimeoutMs: config.offerTimeoutMs,
    dispatchRadiusKm: config.dispatchRadiusKm,
  });
  const orderService = new OrderService(db, geoStore, dispatchQueue, trackingHub);

  // Health & operational metrics
  app.get('/health', { schema: { tags: ['System'], summary: 'Health check' } }, async () => ({
    status: 'ok',
    uptime_seconds: Math.round(process.uptime()),
  }));

  app.get('/api/metrics', { schema: { tags: ['System'], summary: 'Operational dispatch & surge metrics' } }, async () => {
    const pendingRow = db.db
      .prepare("SELECT COUNT(*) as cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL")
      .get() as { cnt: number };
    const availableRiders = geoStore.countAvailableRiders();
    return {
      pending_dispatch_orders: pendingRow.cnt,
      available_riders: availableRiders,
      surge_multiplier: computeSurgeMultiplier(pendingRow.cnt, availableRiders),
      queue_depth: dispatchQueue.size(),
      sse_subscribers: trackingHub.getSubscriberCount(),
    };
  });

  registerAuthRoutes(app, db, config);
  registerOrderRoutes(app, orderService, config);
  registerLocationRoutes(app, db, geoStore, trackingHub, config);
  registerDispatchRoutes(app, dispatchWorker, orderService, config);
  registerTrackingRoutes(app, orderService, geoStore, trackingHub, config);
  registerPaymentRoutes(app, db, geoStore, trackingHub, config);
  registerSupportRoutes(app, db, orderService, geoStore, config);
  registerEvalRoutes(app, db, geoStore, config);

  const close = async () => {
    dispatchQueue.close();
    dispatchWorker.close();
    geoStore.stopOfflineSweep();
    trackingHub.close();
    await app.close();
    db.close();
  };

  return {
    app,
    config,
    db,
    geoStore,
    dispatchQueue,
    dispatchWorker,
    trackingHub,
    orderService,
    close,
  };
}
