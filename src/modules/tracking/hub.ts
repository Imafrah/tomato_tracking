import type { ServerResponse } from 'node:http';
import type { OrderRecord } from '../../db/types.js';
import { estimateEtaSeconds, haversineKm } from '../../utils/geo.js';

export interface RiderPoint {
  lat: number;
  lng: number;
  updated_at: number;
}

export interface TrackingSnapshot {
  order_id: string;
  status: OrderRecord['status'];
  rider_id: string | null;
  rider_location: RiderPoint | null;
  eta_seconds: number | null;
  updated_at: number;
}

export function computeOrderEtaSeconds(
  order: OrderRecord,
  riderLocation: RiderPoint | null
): number | null {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;

  const pickupToDropoffKm = haversineKm(
    order.pickup_lat,
    order.pickup_lng,
    order.dropoff_lat,
    order.dropoff_lng
  );

  if (order.status === 'PICKED_UP') {
    if (riderLocation) {
      const remainingKm = haversineKm(
        riderLocation.lat,
        riderLocation.lng,
        order.dropoff_lat,
        order.dropoff_lng
      );
      return estimateEtaSeconds(remainingKm);
    }
    return estimateEtaSeconds(pickupToDropoffKm);
  }

  if (riderLocation) {
    const toPickupKm = haversineKm(
      riderLocation.lat,
      riderLocation.lng,
      order.pickup_lat,
      order.pickup_lng
    );
    const prepBuffer = order.status === 'PLACED' || order.status === 'ACCEPTED' ? 180 : 30;
    return estimateEtaSeconds(toPickupKm + pickupToDropoffKm) + prepBuffer;
  }

  const baseBuffer = order.status === 'READY' ? 180 : 360;
  return estimateEtaSeconds(pickupToDropoffKm) + baseBuffer;
}

export class TrackingHub {
  private readonly subscribers = new Map<string, Set<ServerResponse>>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor() {
    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.subscribers.values()) {
        for (const res of clients) {
          if (!res.writableEnded) {
            res.write(': ping\n\n');
          }
        }
      }
    }, 15000);
    this.heartbeatTimer.unref();
  }

  public subscribe(orderId: string, res: ServerResponse, initialSnapshot: TrackingSnapshot): () => void {
    let clients = this.subscribers.get(orderId);
    if (!clients) {
      clients = new Set();
      this.subscribers.set(orderId, clients);
    }
    clients.add(res);

    this.writeEvent(res, 'snapshot', initialSnapshot);

    const cleanup = () => {
      const set = this.subscribers.get(orderId);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          this.subscribers.delete(orderId);
        }
      }
    };

    res.on('close', cleanup);
    return cleanup;
  }

  public publish(orderId: string, eventType: string, payload: unknown): void {
    const clients = this.subscribers.get(orderId);
    if (!clients || clients.size === 0) return;

    for (const res of clients) {
      if (res.writableEnded) {
        clients.delete(res);
        continue;
      }
      this.writeEvent(res, eventType, payload);
    }
  }

  private writeEvent(res: ServerResponse, eventType: string, payload: unknown): void {
    res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  public getSubscriberCount(orderId?: string): number {
    if (orderId) {
      return this.subscribers.get(orderId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.subscribers.values()) {
      total += set.size;
    }
    return total;
  }

  public close(): void {
    clearInterval(this.heartbeatTimer);
    for (const clients of this.subscribers.values()) {
      for (const res of clients) {
        if (!res.writableEnded) {
          res.end();
        }
      }
    }
    this.subscribers.clear();
  }
}
