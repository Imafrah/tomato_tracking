import { buildApp } from './app.js';

async function main(): Promise<void> {
  const ctx = await buildApp();

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await ctx.app.listen({ port: ctx.config.port, host: ctx.config.host });
  console.log(`Tomato Live API listening on http://${ctx.config.host}:${ctx.config.port}`);
  console.log(`OpenAPI docs available at http://${ctx.config.host}:${ctx.config.port}/docs`);
}

main().catch((err) => {
  console.error('Failed to start Tomato Live:', err);
  process.exit(1);
});
