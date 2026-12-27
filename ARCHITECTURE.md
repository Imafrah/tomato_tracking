# Tomato Live — Architecture & Design

## System Overview

```mermaid
flowchart LR
    C[Customer / Restaurant / Rider] -->|HTTP + JWT| API[Fastify API + Rate Limiter]
    P[Payment Provider] -->|HMAC-SHA256 Webhook| API
    API -->|Idempotent Writes| DB[(SQLite WAL)]
    API -->|Enqueue READY order| Q[Async DispatchQueue]
    Q -->|Async Worker| W[DispatchWorker]
    W -->|Nearest Available| GEO[In-Memory Spatial Grid GeoStore]
    R[Rider Pings 5s] -->|POST /location| GEO
    W -->|Offer Timeout 30s| W
    API & W & GEO -->|Publish Events| HUB[SSE TrackingHub]
    HUB -->|text/event-stream| C
```

## Data Model
- **`users`**: Authentication principals (`id`, `email`, `password_hash`, `role`, `name`).
- **`riders`**: Capacity, `active_orders_count`, `is_online`, `last_lat`, `last_lng`, `last_seen_at`.
- **`restaurants`**: Pickup coordinates (`lat`, `lng`).
- **`orders`**: Core order lifecycle (`status`, `payment_status`, `rider_id`, `total`, `surge_multiplier`, pickup/dropoff coordinates, stage timestamps).
- **`idempotency_keys`**: Composite `(key, actor_id)` with `request_hash` and `order_id` to guarantee idempotent `POST /api/orders`.
- **`dispatch_offers`**: Tracks each offer (`PENDING`, `ACCEPTED`, `DECLINED`, `EXPIRED`, `CANCELLED`), `attempt_number`, `distance_km`, `is_batched`, `expires_at`.
- **`webhook_events`**: Processed webhook `id`s for idempotent payment handling.
- **`order_events`**: Append-only audit trail used by AI support tools and ops delay classification.

## Key Design Decisions & Walkthrough Q&A

### 1. How do we prevent double assignment under parallel dispatch?
- **Single-writer atomic transaction (`BEGIN IMMEDIATE`)**: In `DispatchWorker.acceptOffer`, SQLite's `BEGIN IMMEDIATE` acquires a write lock before reading offer, order, and rider state.
- **Conditional SQL guards**:
  - `UPDATE orders SET rider_id = ? WHERE id = ? AND rider_id IS NULL AND status = 'READY'` (must affect exactly `1` row).
  - `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = ? AND active_orders_count < capacity` (must affect exactly `1` row).
  - All other `PENDING` offers for the order are atomically marked `CANCELLED`.
- Even if 50 riders or 5 parallel requests hit `POST /api/riders/:id/offers/:offerId/accept` simultaneously, exactly one succeeds (`200`) and all others receive `409 Conflict`.

### 2. What happens when a rider accepts after the 30s timeout?
- Each offer has an `expires_at = created_at + 30000` timestamp and a background timer.
- If the timer fires first, it marks the offer `EXPIRED` and re-enqueues the `order_id` to offer the next nearest rider.
- If the rider calls `/accept` after `expires_at` but before the timer callback runs, `acceptOffer` checks `now > offer.expires_at` inside the transaction, marks the offer `EXPIRED`, commits, re-enqueues the order for the next rider, and returns `409 OFFER_EXPIRED`.

### 3. How do rider location writes scale (50,000 orders/day, 5s pings)?
- **In-memory spatial grid (`0.05°` ~5.5 km buckets)**: `GeoStore` maintains an `O(1)` rider map and spatial grid in memory, so `findNearestAvailableRiders` only inspects nearby grid cells and computes exact Haversine distances without scanning the database.
- **SQLite WAL mode**: `PRAGMA journal_mode = WAL` + `synchronous = NORMAL` allows non-blocking reads alongside fast single-row location updates.
- **Horizontal scaling path**: The `GeoStore` and `DispatchQueue` interfaces are cleanly isolated so they can be swapped to Redis `GEOADD`/`GEOSEARCH` and BullMQ/Redis Streams without changing any route or worker logic.

### 4. Bonus Features & Trade-offs
- **2-Order Route Batching**: Riders with `active_orders_count < capacity` remain eligible in `GeoStore` with a `+1.0 km` distance penalty so idle riders are preferred first, while nearby active riders can batch a second order when idle supply is tight.
- **Surge-Aware Assignment**: `computeSurgeMultiplier` tracks pending `READY` orders vs available riders (`1.0x` to `1.75x`), exposed via `/api/metrics` and applied to new order totals.
- **Single Deployable Trade-off**: Using SQLite WAL + in-process `DispatchQueue` gives zero-dependency deployment and sub-millisecond dispatch latency on a single node; multi-instance horizontal scaling would swap `GeoStore` to Redis GEO and `DispatchQueue` to Redis Streams.
