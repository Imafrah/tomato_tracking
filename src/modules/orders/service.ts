import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { OrderRecord, OrderStatus, RestaurantRecord, UserRole } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';
import { computeSurgeMultiplier } from '../../utils/geo.js';
import type { DispatchQueue } from '../dispatch/queue.js';
import type { GeoStore } from '../locations/geoStore.js';
import { computeOrderEtaSeconds, type TrackingHub } from '../tracking/hub.js';
import { validateOrderTransition } from './stateMachine.js';

export interface OrderItemInput {
  name: string;
  quantity: number;
  price: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItemInput[];
  total?: number;
  pickup?: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
}

export class OrderService {
  private readonly db: AppDatabase;
  private readonly geoStore: GeoStore;
  private readonly dispatchQueue: DispatchQueue;
  private readonly trackingHub: TrackingHub;

  constructor(
    db: AppDatabase,
    geoStore: GeoStore,
    dispatchQueue: DispatchQueue,
    trackingHub: TrackingHub
  ) {
    this.db = db;
    this.geoStore = geoStore;
    this.dispatchQueue = dispatchQueue;
    this.trackingHub = trackingHub;
  }

  public createOrder(
    customerId: string,
    idempotencyKey: string,
    input: CreateOrderInput
  ): { order: Record<string, unknown>; created: boolean } {
    const requestHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(input))
      .digest('hex');

    const now = Date.now();

    const txResult = this.db.runInTransaction(() => {
      const existingKey = this.db.db
        .prepare('SELECT request_hash, order_id FROM idempotency_keys WHERE key = ? AND actor_id = ?')
        .get(idempotencyKey, customerId) as { request_hash: string; order_id: string } | undefined;

      if (existingKey) {
        if (existingKey.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key already used with a different request payload'
          );
        }
        const existingOrder = this.db.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(existingKey.order_id) as unknown as OrderRecord;
        return { order: existingOrder, created: false };
      }

      const restaurant = this.db.db
        .prepare('SELECT * FROM restaurants WHERE id = ?')
        .get(input.restaurant_id) as RestaurantRecord | undefined;

      const pickupLat = input.pickup?.lat ?? restaurant?.lat;
      const pickupLng = input.pickup?.lng ?? restaurant?.lng;
      if (pickupLat === undefined || pickupLng === undefined) {
        throw new AppError(
          400,
          'INVALID_RESTAURANT_OR_PICKUP',
          'Restaurant not found and no pickup coordinates provided'
        );
      }

      const pendingRow = this.db.db
        .prepare("SELECT COUNT(*) as cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL")
        .get() as { cnt: number };
      const availableRiders = this.geoStore.countAvailableRiders(now);
      const surgeMultiplier = computeSurgeMultiplier(pendingRow.cnt, availableRiders);

      const computedSubtotal = input.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
      const total =
        input.total !== undefined
          ? Number(input.total.toFixed(2))
          : Number((computedSubtotal * surgeMultiplier).toFixed(2));

      const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

      this.db.db
        .prepare(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, rider_id, status, payment_status,
            items_json, total, surge_multiplier,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            promised_eta_seconds, placed_at, updated_at
          ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, 1800, ?, ?)`
        )
        .run(
          orderId,
          customerId,
          input.restaurant_id,
          JSON.stringify(input.items),
          total,
          surgeMultiplier,
          pickupLat,
          pickupLng,
          input.dropoff.lat,
          input.dropoff.lng,
          now,
          now
        );

      this.db.db
        .prepare(
          'INSERT INTO idempotency_keys (key, actor_id, request_hash, order_id, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(idempotencyKey, customerId, requestHash, orderId, now);

      this.db.recordOrderEvent(
        orderId,
        'ORDER_PLACED',
        { customer_id: customerId, restaurant_id: input.restaurant_id, total, surge_multiplier: surgeMultiplier },
        now
      );

      const createdOrder = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as unknown as OrderRecord;
      return { order: createdOrder, created: true };
    });

    return {
      order: this.formatOrder(txResult.order),
      created: txResult.created,
    };
  }

  public getOrderById(orderId: string): OrderRecord {
    const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRecord
      | undefined;
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    return order;
  }

  public transitionStatus(
    orderId: string,
    nextStatus: OrderStatus,
    actorRole: UserRole,
    actorId: string
  ): Record<string, unknown> {
    const now = Date.now();
    let releasedRiderId: string | null = null;

    const updatedOrder = this.db.runInTransaction(() => {
      const order = this.getOrderById(orderId);
      validateOrderTransition(order, nextStatus, actorRole, actorId);

      const timestampCol: Partial<Record<OrderStatus, string>> = {
        ACCEPTED: 'accepted_at',
        READY: 'ready_at',
        PICKED_UP: 'picked_up_at',
        DELIVERED: 'delivered_at',
        CANCELLED: 'cancelled_at',
      };

      const col = timestampCol[nextStatus];
      if (col) {
        this.db.db
          .prepare(`UPDATE orders SET status = ?, ${col} = ?, updated_at = ? WHERE id = ?`)
          .run(nextStatus, now, now, orderId);
      } else {
        this.db.db
          .prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
          .run(nextStatus, now, orderId);
      }

      if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && order.rider_id) {
        this.db.db
          .prepare(
            'UPDATE riders SET active_orders_count = MAX(0, active_orders_count - 1) WHERE id = ?'
          )
          .run(order.rider_id);
        releasedRiderId = order.rider_id;
      }

      if (nextStatus === 'CANCELLED') {
        this.db.db
          .prepare(
            "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'"
          )
          .run(now, orderId);
      }

      this.db.recordOrderEvent(
        orderId,
        'STATUS_CHANGED',
        { from: order.status, to: nextStatus, actor_role: actorRole, actor_id: actorId },
        now
      );

      return this.getOrderById(orderId);
    });

    if (releasedRiderId) {
      this.geoStore.syncRiderCapacity(releasedRiderId);
    }

    if (nextStatus === 'READY') {
      this.dispatchQueue.enqueue(orderId);
    }

    const riderLoc = updatedOrder.rider_id ? this.geoStore.getLocation(updatedOrder.rider_id) : null;
    const point = riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt } : null;

    this.trackingHub.publish(orderId, 'status', {
      order_id: orderId,
      status: updatedOrder.status,
      rider_id: updatedOrder.rider_id,
      rider_location: point,
      eta_seconds: computeOrderEtaSeconds(updatedOrder, point),
      updated_at: now,
    });

    return this.formatOrder(updatedOrder);
  }

  public formatOrder(order: OrderRecord): Record<string, unknown> {
    const riderLoc = order.rider_id ? this.geoStore.getLocation(order.rider_id) : null;
    const point = riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt } : null;

    return {
      id: order.id,
      status: order.status,
      total: order.total,
      payment_status: order.payment_status,
      customer_id: order.customer_id,
      restaurant_id: order.restaurant_id,
      rider_id: order.rider_id,
      surge_multiplier: order.surge_multiplier,
      items: JSON.parse(order.items_json),
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      eta_seconds: computeOrderEtaSeconds(order, point),
      rider_location: point,
      placed_at: order.placed_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      updated_at: order.updated_at,
    };
  }
}
