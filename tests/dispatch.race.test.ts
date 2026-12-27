import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../src/app.js';

function signWebhook(secret: string, rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

describe('Dispatch Concurrency, Capacity, and Timeout Races (G1)', () => {
  let ctx: AppContext;
  let baseUrl: string;

  beforeAll(async () => {
    ctx = await buildApp({
      dbPath: ':memory:',
      paymentWebhookSecret: 'whsec_aiopen_r2_test',
      enableEvalHooks: true,
      offerTimeoutMs: 150, // Fast timeout for race tests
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

  async function createReadyOrder(customerToken: string, restaurantId: string, key: string) {
    const res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customerToken}`,
        'Idempotency-Key': key,
      },
      body: JSON.stringify({
        restaurant_id: restaurantId,
        items: [{ name: 'Biryani', quantity: 1, price: 300 }],
        total: 300,
        dropoff: { lat: 12.98, lng: 77.6 },
      }),
    });
    const order = (await res.json()) as { id: string };

    const whBody = JSON.stringify({
      id: `evt_${key}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 300 },
    });
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook('whsec_aiopen_r2_test', whBody),
      },
      body: whBody,
    });
    return order.id;
  }

  it('prevents double assignment under parallel accept calls and enforces rider capacity', async () => {
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1,
      }),
    });
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const orderId = await createReadyOrder(customer.token, restaurant.id, 'race-order-1');

    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    let offerId: string | null = null;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const data = (await r.json()) as { offers: Array<{ offer_id: string }> };
      if (data.offers.length > 0) {
        offerId = data.offers[0].offer_id;
        break;
      }
      await new Promise((res) => setTimeout(res, 15));
    }
    expect(offerId).not.toBeNull();

    // Fire 5 parallel accept requests for the exact same offer
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        })
      )
    );

    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200).length).toBe(1);
    expect(statuses.filter((s) => s === 409).length).toBe(4);
  });

  it('rejects acceptance after offer timeout and re-dispatches to the next nearest rider', async () => {
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 13.05, lng: 77.65 },
        rider_capacity: 2,
      }),
    });
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const [r1, r2] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // Place r1 closer than r2
    await fetch(`${baseUrl}/api/riders/${r1.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r1.token}` },
      body: JSON.stringify({ lat: 13.05, lng: 77.65 }),
    });
    await fetch(`${baseUrl}/api/riders/${r2.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r2.token}` },
      body: JSON.stringify({ lat: 13.06, lng: 77.66 }),
    });

    const orderId = await createReadyOrder(customer.token, restaurant.id, 'timeout-order-1');
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    // Wait for r1 to get offer
    let r1OfferId: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${baseUrl}/api/riders/${r1.id}/offers`, {
        headers: { Authorization: `Bearer ${r1.token}` },
      });
      const data = (await res.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
      const match = data.offers.find((o) => o.order_id === orderId);
      if (match) {
        r1OfferId = match.offer_id;
        break;
      }
      await new Promise((res) => setTimeout(res, 15));
    }
    expect(r1OfferId).not.toBeNull();

    // Wait past 150ms offerTimeoutMs
    await new Promise((res) => setTimeout(res, 220));

    // Late accept by r1 must be rejected
    const lateAccept = await fetch(`${baseUrl}/api/riders/${r1.id}/offers/${r1OfferId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r1.token}` },
    });
    expect(lateAccept.status).toBe(409);

    // r2 should now have the offer
    let r2OfferId: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${baseUrl}/api/riders/${r2.id}/offers`, {
        headers: { Authorization: `Bearer ${r2.token}` },
      });
      const data = (await res.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
      const match = data.offers.find((o) => o.order_id === orderId);
      if (match) {
        r2OfferId = match.offer_id;
        break;
      }
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(r2OfferId).not.toBeNull();

    const r2Accept = await fetch(`${baseUrl}/api/riders/${r2.id}/offers/${r2OfferId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${r2.token}` },
    });
    expect(r2Accept.status).toBe(200);
  });
});
