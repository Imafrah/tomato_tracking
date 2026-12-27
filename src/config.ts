export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  jwtSecret: string;
  paymentWebhookSecret: string;
  enableEvalHooks: boolean;
  offerTimeoutMs: number;
  riderOfflineTtlMs: number;
  dispatchRadiusKm: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  geminiApiKey: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    dbPath: process.env.DB_PATH ?? './data/tomato.db',
    jwtSecret: process.env.JWT_SECRET ?? 'tomato-live-dev-secret-change-in-prod',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? 'true').toLowerCase() === 'true',
    offerTimeoutMs: Number(process.env.OFFER_TIMEOUT_MS ?? 30000),
    riderOfflineTtlMs: Number(process.env.RIDER_OFFLINE_TTL_MS ?? 60000),
    dispatchRadiusKm: Number(process.env.DISPATCH_RADIUS_KM ?? 10),
    rateLimitMax: Number(process.env.RATE_LIMIT_MAX ?? 1000),
    rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60000),
    geminiApiKey: process.env.GEMINI_API_KEY ?? '',
    ...overrides,
  };
}
