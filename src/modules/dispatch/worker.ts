import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { DispatchOfferRecord, OrderRecord, RiderRecord } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';
import { computeOrderEtaSeconds, type TrackingHub } from '../tracking/hub.js';
import type { DispatchQueue } from './queue.js';

export interface DispatchWorkerOptions {
  offerTimeoutMs: number;
  dispatchRadiusKm: number;
}

export class DispatchWorker {
  private readonly db: AppDatabase;
  private readonly geoStore: GeoStore;
  private readonly queue: DispatchQueue;
  private readonly trackingHub: TrackingHub;
  private readonly options: DispatchWorkerOptions;
  private readonly offerTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    db: AppDatabase,
    geoStore: GeoStore,
    queue: DispatchQueue,
    trackingHub: TrackingHub,
    options: DispatchWorkerOptions
  ) {
    this.db = db;
    this.geoStore = geoStore;
    this.queue = queue;
    this.trackingHub = trackingHub;
    this.options = options;

    this.queue.setHandler(async (orderId) => {
      this.processOrderDispatch(orderId);
    });
  }

  public processOrderDispatch(orderId: string): void {
    const now = Date.now();
    const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRecord
      | undefined;

    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return;
    }

    // Check if there is already a live PENDING offer for this order
    const existingOffer = this.db.db
      .prepare("SELECT * FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
      .get(orderId) as DispatchOfferRecord | undefined;

    if (existingOffer) {
      if (existingOffer.expires_at > now) {
        return; // Wait for current offer to be accepted, declined, or expire
      }
      // Expire stale offer
      this.db.db
        .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?")
        .run(now, existingOffer.id);
      this.db.recordOrderEvent(orderId, 'OFFER_EXPIRED', {
        offer_id: existingOffer.id,
        rider_id: existingOffer.rider_id,
      });
    }

    // Exclude riders who already declined or timed out on this order
    const triedRows = this.db.db
      .prepare('SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = ?')
      .all(orderId) as { rider_id: string }[];
    const excludeSet = new Set(triedRows.map((r) => r.rider_id));

    let candidates = this.geoStore.findNearestAvailableRiders(
      order.pickup_lat,
      order.pickup_lng,
      this.options.dispatchRadiusKm,
      excludeSet,
      now
    );

    // If all nearby riders have been tried and none accepted, allow re-offering after a cycle
    if (candidates.length === 0 && excludeSet.size > 0) {
      candidates = this.geoStore.findNearestAvailableRiders(
        order.pickup_lat,
        order.pickup_lng,
        this.options.dispatchRadiusKm,
        new Set(),
        now
      );
    }

    if (candidates.length === 0) {
      this.db.recordOrderEvent(orderId, 'NO_RIDER_AVAILABLE', {
        radius_km: this.options.dispatchRadiusKm,
      });
      this.queue.enqueueDelayed(orderId, 1500);
      return;
    }

    const best = candidates[0];
    const attemptRow = this.db.db
      .prepare('SELECT COUNT(*) as cnt FROM dispatch_offers WHERE order_id = ?')
      .get(orderId) as { cnt: number };

    const offerId = `off_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const expiresAt = now + this.options.offerTimeoutMs;

    this.db.db
      .prepare(
        `INSERT INTO dispatch_offers
         (id, order_id, rider_id, status, attempt_number, distance_km, is_batched, created_at, expires_at)
         VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
      )
      .run(
        offerId,
        orderId,
        best.riderId,
        attemptRow.cnt + 1,
        best.distanceKm,
        best.isBatched ? 1 : 0,
        now,
        expiresAt
      );

    this.db.recordOrderEvent(orderId, 'OFFER_SENT', {
      offer_id: offerId,
      rider_id: best.riderId,
      distance_km: Number(best.distanceKm.toFixed(3)),
      is_batched: best.isBatched,
      expires_at: expiresAt,
    });

    this.scheduleOfferTimeout(offerId, orderId, best.riderId, this.options.offerTimeoutMs);
  }

  private scheduleOfferTimeout(offerId: string, orderId: string, riderId: string, delayMs: number): void {
    const existing = this.offerTimers.get(offerId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.offerTimers.delete(offerId);
      const now = Date.now();
      const updated = this.db.db
        .prepare(
          "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'"
        )
        .run(now, offerId);

      if (updated.changes > 0) {
        this.db.recordOrderEvent(orderId, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: riderId }, now);
        this.queue.enqueue(orderId);
      }
    }, delayMs);
    timer.unref();
    this.offerTimers.set(offerId, timer);
  }

  public acceptOffer(riderId: string, offerId: string): { order: OrderRecord; offer: DispatchOfferRecord } {
    const now = Date.now();
    let expiredDetected = false;
    let expiredOrderId: string | null = null;

    const result = this.db.runInTransaction(() => {
      const offer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as DispatchOfferRecord | undefined;

      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }
      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has already expired');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
      }

      if (now > offer.expires_at) {
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        this.db.recordOrderEvent(offer.order_id, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: riderId }, now);
        expiredDetected = true;
        expiredOrderId = offer.order_id;
        return null;
      }

      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(offer.order_id) as OrderRecord | undefined;

      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }
      if (order.status !== 'READY') {
        throw new AppError(409, 'ORDER_NOT_READY', `Order is ${order.status}, cannot assign`);
      }
      if (order.rider_id !== null) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order already assigned to another rider');
      }

      const rider = this.db.db
        .prepare('SELECT * FROM riders WHERE id = ?')
        .get(riderId) as RiderRecord | undefined;

      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
      }
      if (rider.active_orders_count >= rider.capacity) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider has reached maximum concurrent order capacity');
      }

      const orderUpdate = this.db.db
        .prepare("UPDATE orders SET rider_id = ?, updated_at = ? WHERE id = ? AND rider_id IS NULL AND status = 'READY'")
        .run(riderId, now, order.id);

      if (orderUpdate.changes !== 1) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was assigned concurrently');
      }

      const riderUpdate = this.db.db
        .prepare(
          'UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = ? AND active_orders_count < capacity'
        )
        .run(riderId);

      if (riderUpdate.changes !== 1) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider reached capacity concurrently');
      }

      this.db.db
        .prepare("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?")
        .run(now, offerId);

      this.db.db
        .prepare(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND id != ? AND status = 'PENDING'"
        )
        .run(now, order.id, offerId);

      this.db.recordOrderEvent(
        order.id,
        'RIDER_ASSIGNED',
        { rider_id: riderId, offer_id: offerId, is_batched: offer.is_batched === 1 },
        now
      );

      const updatedOrder = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(order.id) as unknown as OrderRecord;
      const updatedOffer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as unknown as DispatchOfferRecord;

      return { order: updatedOrder, offer: updatedOffer };
    });

    if (expiredDetected) {
      if (expiredOrderId) {
        this.queue.enqueue(expiredOrderId);
      }
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer timeout elapsed before acceptance');
    }

    if (!result) {
      throw new AppError(500, 'DISPATCH_ERROR', 'Unexpected dispatch error');
    }

    const timer = this.offerTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.offerTimers.delete(offerId);
    }

    this.geoStore.syncRiderCapacity(riderId);

    const riderLoc = this.geoStore.getLocation(riderId);
    const point = riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt } : null;
    this.trackingHub.publish(result.order.id, 'tracking', {
      order_id: result.order.id,
      status: result.order.status,
      rider_id: riderId,
      rider_location: point,
      eta_seconds: computeOrderEtaSeconds(result.order, point),
      updated_at: now,
    });

    return result;
  }

  public declineOffer(riderId: string, offerId: string): void {
    const now = Date.now();
    const offer = this.db.db
      .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
      .get(offerId) as DispatchOfferRecord | undefined;

    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
    }
    if (offer.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
    }

    this.db.db
      .prepare("UPDATE dispatch_offers SET status = 'DECLINED', responded_at = ? WHERE id = ?")
      .run(now, offerId);

    const timer = this.offerTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.offerTimers.delete(offerId);
    }

    this.db.recordOrderEvent(offer.order_id, 'OFFER_DECLINED', { offer_id: offerId, rider_id: riderId }, now);
    this.queue.enqueue(offer.order_id);
  }

  public getPendingOffersForRider(riderId: string): Array<{ offer_id: string; order_id: string; expires_at: number; distance_km: number }> {
    const now = Date.now();
    // Lazily expire any elapsed offers for this rider
    this.db.db
      .prepare(
        "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE rider_id = ? AND status = 'PENDING' AND expires_at <= ?"
      )
      .run(now, riderId, now);

    const rows = this.db.db
      .prepare(
        "SELECT id as offer_id, order_id, expires_at, distance_km FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING' ORDER BY created_at ASC"
      )
      .all(riderId) as Array<{ offer_id: string; order_id: string; expires_at: number; distance_km: number }>;

    return rows;
  }

  public close(): void {
    for (const timer of this.offerTimers.values()) {
      clearTimeout(timer);
    }
    this.offerTimers.clear();
  }
}
