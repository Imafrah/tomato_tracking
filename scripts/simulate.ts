import crypto from 'node:crypto';
import { buildApp } from '../src/app.js';

const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 200);
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const RESTAURANT_COUNT = 15;
const CUSTOMER_COUNT = 40;
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function main() {
  const startedAt = Date.now();
  const ctx = await buildApp({
    dbPath: ':memory:',
    enableEvalHooks: true,
    paymentWebhookSecret: WEBHOOK_SECRET,
    rateLimitMax: 100000,
  });

  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = ctx.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;

  console.log(`Simulation started: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders...`);

  const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });
  const actors = (await actorsRes.json()) as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  // Create, pay, and mark READY all orders in parallel batches
  const orderIds: string[] = [];
  const batchSize = 25;
  for (let i = 0; i < ORDER_COUNT; i += batchSize) {
    const chunk = Array.from({ length: Math.min(batchSize, ORDER_COUNT - i) }, async (_, idx) => {
      const n = i + idx;
      const customer = actors.customers[n % actors.customers.length];
      const restaurant = actors.restaurants[n % actors.restaurants.length];

      const createRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `sim-order-${n}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ name: 'Combo Meal', quantity: 1, price: 250 }],
          total: 250,
          dropoff: {
            lat: 12.9716 + (Math.random() - 0.5) * 0.02,
            lng: 77.5946 + (Math.random() - 0.5) * 0.02,
          },
        }),
      });
      const order = (await createRes.json()) as { id: string };

      const whBody = JSON.stringify({
        id: `sim_evt_${n}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 250 },
      });
      await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': signWebhook(whBody),
        },
        body: whBody,
      });

      await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restaurant.token}`,
        },
        body: JSON.stringify({ status: 'READY' }),
      });

      return order.id;
    });

    orderIds.push(...(await Promise.all(chunk)));
  }

  let deliveredCount = 0;
  const riderAssignedOrders = new Map<string, Set<string>>();

  // Simulate moving riders + offer acceptance + pickup + delivery loop
  for (let tick = 0; tick < 60 && deliveredCount < ORDER_COUNT; tick++) {
    await Promise.all(
      actors.riders.map(async (rider) => {
        // 1. Move rider
        await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({
            lat: 12.9716 + (Math.random() - 0.5) * 0.012,
            lng: 77.5946 + (Math.random() - 0.5) * 0.012,
          }),
        });

        // 2. Poll and accept offers
        const offersRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        const offersData = (await offersRes.json()) as {
          offers: Array<{ offer_id: string; order_id: string }>;
        };

        for (const offer of offersData.offers) {
          const accRes = await fetch(
            `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${rider.token}` },
            }
          );
          if (accRes.status === 200) {
            let set = riderAssignedOrders.get(rider.id);
            if (!set) {
              set = new Set();
              riderAssignedOrders.set(rider.id, set);
            }
            set.add(offer.order_id);
          }
        }

        // 3. Progress active orders to PICKED_UP -> DELIVERED
        const active = riderAssignedOrders.get(rider.id);
        if (active && active.size > 0) {
          for (const oid of Array.from(active)) {
            await fetch(`${baseUrl}/api/orders/${oid}/status`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            const delRes = await fetch(`${baseUrl}/api/orders/${oid}/status`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (delRes.status === 200) {
              active.delete(oid);
              deliveredCount++;
            }
          }
        }
      })
    );

    await new Promise((r) => setTimeout(r, 30));
  }

  // Verify zero double assignment in DB
  const dupCheck = ctx.db.db
    .prepare(
      "SELECT order_id, COUNT(*) as cnt FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING cnt > 1"
    )
    .all();

  const durationMs = Date.now() - startedAt;
  console.log({
    orders_created: orderIds.length,
    orders_delivered: deliveredCount,
    double_assignments: dupCheck.length,
    duration_ms: durationMs,
    throughput_orders_per_sec: Number(((deliveredCount / durationMs) * 1000).toFixed(2)),
  });

  await ctx.close();
  if (dupCheck.length > 0 || deliveredCount < ORDER_COUNT) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
