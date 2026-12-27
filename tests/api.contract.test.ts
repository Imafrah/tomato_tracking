import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../src/app.js';

function signWebhook(secret: string, rawBody: string, timestampSec = Math.floor(Date.now() / 1000)): string {
  const sig = crypto.createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

describe('Tomato Live API Contract & Integration', () => {
  let ctx: AppContext;
  let baseUrl: string;

  beforeAll(async () => {
    ctx = await buildApp({
      dbPath: ':memory:',
      paymentWebhookSecret: 'whsec_aiopen_r2_test',
      enableEvalHooks: true,
      offerTimeoutMs: 5000,
      riderOfflineTtlMs: 60000,
    });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 3000;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('serves OpenAPI docs at /docs and /docs/json', async () => {
    const docsRes = await fetch(`${baseUrl}/docs`);
    expect(docsRes.status).toBe(200);
    const jsonRes = await fetch(`${baseUrl}/docs/json`);
    expect(jsonRes.status).toBe(200);
    const spec = (await jsonRes.json()) as { openapi: string; info: { title: string } };
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe('Tomato Live API');
  });

  it('enforces idempotency, payment-gated acceptance, state machine, webhook security, SSE tracking, and grounded AI support', async () => {
    // 1. Seed actors via eval hook
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    expect(actorsRes.status).toBe(201);
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // 2. Idempotent order creation
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }],
      total: 240,
      dropoff: { lat: 12.98, lng: 77.6 },
    };

    const create1 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify(orderPayload),
    });
    expect(create1.status).toBe(201);
    const order1 = (await create1.json()) as { id: string; status: string; total: number };
    expect(order1.status).toBe('PLACED');
    expect(order1.total).toBe(240);

    // Replay same Idempotency-Key -> same order, no duplicate
    const create2 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify(orderPayload),
    });
    expect(create2.status).toBe(200);
    const order2 = (await create2.json()) as { id: string };
    expect(order2.id).toBe(order1.id);

    // Different payload with same key -> 409
    const createConflict = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'idem-order-1',
      },
      body: JSON.stringify({ ...orderPayload, total: 999 }),
    });
    expect(createConflict.status).toBe(409);

    // 3. Cannot accept order before payment succeeds
    const prematureAccept = await fetch(`${baseUrl}/api/orders/${order1.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(prematureAccept.status).toBe(409);

    // 4. Forged & expired webhooks rejected
    const webhookBody = JSON.stringify({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: order1.id, amount: 240 },
    });

    const forgedRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      body: webhookBody,
    });
    expect(forgedRes.status).toBe(401);

    const expiredTs = Math.floor(Date.now() / 1000) - 600;
    const expiredRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody, expiredTs),
      },
      body: webhookBody,
    });
    expect(expiredRes.status).toBe(401);

    // 5. Valid webhook transitions PLACED -> ACCEPTED
    const validWebhookRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody),
      },
      body: webhookBody,
    });
    expect(validWebhookRes.status).toBe(200);
    const webhookJson = (await validWebhookRes.json()) as { received: boolean; idempotent: boolean };
    expect(webhookJson.received).toBe(true);
    expect(webhookJson.idempotent).toBe(false);

    // Replayed same webhook event id -> idempotent
    const replayRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody),
      },
      body: webhookBody,
    });
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { idempotent: boolean };
    expect(replayJson.idempotent).toBe(true);

    // 6. Subscribe to SSE tracking before READY
    const abortController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${order1.id}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: abortController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    expect(firstText).toContain('event: snapshot');
    expect(firstText).toContain('"status":"ACCEPTED"');

    // 7. Mark READY -> triggers async dispatch
    const readyRes = await fetch(`${baseUrl}/api/orders/${order1.id}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
    expect(readyRes.status).toBe(200);

    // Poll rider offers
    let offerId: string | null = null;
    for (let i = 0; i < 20; i++) {
      const offersRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const offersJson = (await offersRes.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
      if (offersJson.offers.length > 0) {
        offerId = offersJson.offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(offerId).not.toBeNull();

    // Accept offer
    const acceptRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    expect(acceptRes.status).toBe(200);

    // Send rider location ping and verify SSE receives tracking event
    const pingRes = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rider.token}`,
      },
      body: JSON.stringify({ lat: 12.975, lng: 77.596 }),
    });
    expect(pingRes.status).toBe(200);

    let receivedTracking = false;
    for (let i = 0; i < 5; i++) {
      const chunk = await reader.read();
      const text = decoder.decode(chunk.value);
      if (text.includes('event: tracking') && text.includes('12.975')) {
        receivedTracking = true;
        break;
      }
    }
    expect(receivedTracking).toBe(true);
    abortController.abort();

    // 8. AI support grounded check
    const supportRes = await fetch(`${baseUrl}/api/support/ask`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
      },
      body: JSON.stringify({
        order_id: order1.id,
        question: 'Where is my order and why is it taking time?',
      }),
    });
    expect(supportRes.status).toBe(200);
    const supportJson = (await supportRes.json()) as {
      status: string;
      answer: string;
      tool_calls: Array<{ tool: string }>;
      delay_classification: { reason: string };
    };
    expect(supportJson.status).toBe('READY');
    expect(supportJson.answer).toContain('READY');
    expect(supportJson.tool_calls.map((t) => t.tool)).toContain('get_order_status');
    expect(supportJson.delay_classification.reason).toBe('ON_TIME');
  });

  it('marks riders offline after 60s of silence', () => {
    const oldTime = Date.now() - 65000;
    const actors = ctx.db.db.prepare('SELECT id FROM riders LIMIT 1').get() as { id: string };
    ctx.geoStore.updateLocation(actors.id, 12.97, 77.59, oldTime);
    const offline = ctx.geoStore.sweepOfflineRiders(Date.now());
    expect(offline).toContain(actors.id);
    const loc = ctx.geoStore.getLocation(actors.id);
    expect(loc?.isOnline).toBe(false);
  });
});
