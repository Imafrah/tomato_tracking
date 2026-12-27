import type { AppDatabase } from '../../db/database.js';
import type { DelayReason, DispatchOfferRecord, OrderRecord } from '../../db/types.js';
import { AppError } from '../../utils/errors.js';
import type { GeoStore } from '../locations/geoStore.js';
import { computeOrderEtaSeconds } from '../tracking/hub.js';

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export class SupportTools {
  private readonly db: AppDatabase;
  private readonly geoStore: GeoStore;

  constructor(db: AppDatabase, geoStore: GeoStore) {
    this.db = db;
    this.geoStore = geoStore;
  }

  public getOrderStatus(orderId: string) {
    const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRecord
      | undefined;
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      placed_at: order.placed_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      promised_eta_seconds: order.promised_eta_seconds,
    };
  }

  public getDispatchHistory(orderId: string) {
    const offers = this.db.db
      .prepare('SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY created_at ASC')
      .all(orderId) as unknown as DispatchOfferRecord[];

    return {
      total_offers: offers.length,
      expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
      declined_offers: offers.filter((o) => o.status === 'DECLINED').length,
      pending_offers: offers.filter((o) => o.status === 'PENDING').length,
      accepted_offer: offers.find((o) => o.status === 'ACCEPTED') ?? null,
    };
  }

  public getRiderTracking(orderId: string) {
    const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRecord
      | undefined;
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    if (!order.rider_id) {
      return {
        assigned: false,
        rider_id: null,
        is_online: false,
        location: null,
        eta_seconds: computeOrderEtaSeconds(order, null),
      };
    }

    const loc = this.geoStore.getLocation(order.rider_id);
    const point = loc ? { lat: loc.lat, lng: loc.lng, updated_at: loc.lastSeenAt } : null;
    return {
      assigned: true,
      rider_id: order.rider_id,
      is_online: loc?.isOnline ?? false,
      last_seen_age_seconds: loc ? Math.round((Date.now() - loc.lastSeenAt) / 1000) : null,
      location: point,
      eta_seconds: computeOrderEtaSeconds(order, point),
    };
  }

  public classifyDelayReason(orderId: string): {
    reason: DelayReason;
    explanation: string;
    elapsed_seconds: number;
  } {
    const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
      | OrderRecord
      | undefined;
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    const now = Date.now();
    const elapsedSeconds = Math.round((now - order.placed_at) / 1000);

    if (order.status === 'CANCELLED') {
      return {
        reason: 'CANCELLED',
        explanation: 'The order has been cancelled.',
        elapsed_seconds: elapsedSeconds,
      };
    }

    if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
      return {
        reason: 'PAYMENT_PENDING',
        explanation: 'The order is waiting for payment confirmation before the restaurant can accept it.',
        elapsed_seconds: elapsedSeconds,
      };
    }

    if (order.status === 'ACCEPTED' && order.accepted_at) {
      const prepSeconds = Math.round((now - order.accepted_at) / 1000);
      if (prepSeconds > 900) {
        return {
          reason: 'RESTAURANT_PREP_DELAY',
          explanation: `Restaurant preparation has taken ${Math.round(prepSeconds / 60)} minutes so far.`,
          elapsed_seconds: elapsedSeconds,
        };
      }
      return {
        reason: 'ON_TIME',
        explanation: 'The restaurant is currently preparing the order within normal prep time.',
        elapsed_seconds: elapsedSeconds,
      };
    }

    if (order.status === 'READY' && !order.rider_id) {
      const dispatch = this.getDispatchHistory(orderId);
      if (dispatch.expired_offers > 0 || dispatch.declined_offers > 0) {
        return {
          reason: 'DISPATCH_TIMEOUT',
          explanation: `${dispatch.expired_offers} offer(s) timed out and ${dispatch.declined_offers} were declined; dispatch is contacting the next nearest rider.`,
          elapsed_seconds: elapsedSeconds,
        };
      }
      return {
        reason: 'NO_RIDER_AVAILABLE',
        explanation: 'Order is ready for pickup and queued for the nearest available rider.',
        elapsed_seconds: elapsedSeconds,
      };
    }

    if (order.rider_id) {
      const tracking = this.getRiderTracking(orderId);
      if (!tracking.is_online) {
        return {
          reason: 'RIDER_OFFLINE',
          explanation: 'Assigned rider has not sent a location ping in over 60 seconds.',
          elapsed_seconds: elapsedSeconds,
        };
      }
      if (
        order.status === 'PICKED_UP' &&
        tracking.eta_seconds !== null &&
        elapsedSeconds + tracking.eta_seconds > order.promised_eta_seconds
      ) {
        return {
          reason: 'TRANSIT_DELAY',
          explanation: `Rider is en route; current ETA is ${Math.ceil(tracking.eta_seconds / 60)} min, exceeding promised delivery window.`,
          elapsed_seconds: elapsedSeconds,
        };
      }
    }

    return {
      reason: 'ON_TIME',
      explanation: `Order is progressing normally in status ${order.status}.`,
      elapsed_seconds: elapsedSeconds,
    };
  }
}
