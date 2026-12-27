import type { AppDatabase } from '../../db/database.js';
import type { RiderRecord } from '../../db/types.js';
import { haversineKm } from '../../utils/geo.js';

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  lastSeenAt: number;
  isOnline: boolean;
  capacity: number;
  activeOrdersCount: number;
}

export interface NearbyRiderCandidate {
  riderId: string;
  lat: number;
  lng: number;
  distanceKm: number;
  capacity: number;
  activeOrdersCount: number;
  isBatched: boolean;
}

/**
 * Spatial grid + in-memory index backed by SQLite for high-frequency rider pings.
 * Grid cell size ~0.05 deg (~5.5 km) gives fast neighborhood filtering before exact Haversine sort.
 */
export class GeoStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly grid = new Map<string, Set<string>>();
  private readonly riderCell = new Map<string, string>();
  private readonly offlineTtlMs: number;
  private readonly db: AppDatabase;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(db: AppDatabase, offlineTtlMs: number) {
    this.db = db;
    this.offlineTtlMs = offlineTtlMs;
    this.hydrateFromDb();
  }

  private cellKey(lat: number, lng: number): string {
    const latBucket = Math.floor(lat / 0.05);
    const lngBucket = Math.floor(lng / 0.05);
    return `${latBucket}:${lngBucket}`;
  }

  private setGridCell(riderId: string, lat: number, lng: number): void {
    const nextCell = this.cellKey(lat, lng);
    const prevCell = this.riderCell.get(riderId);
    if (prevCell === nextCell) return;

    if (prevCell) {
      const prevSet = this.grid.get(prevCell);
      if (prevSet) {
        prevSet.delete(riderId);
        if (prevSet.size === 0) this.grid.delete(prevCell);
      }
    }

    let nextSet = this.grid.get(nextCell);
    if (!nextSet) {
      nextSet = new Set();
      this.grid.set(nextCell, nextSet);
    }
    nextSet.add(riderId);
    this.riderCell.set(riderId, nextCell);
  }

  public hydrateFromDb(): void {
    const rows = this.db.db
      .prepare('SELECT id, capacity, active_orders_count, is_online, last_lat, last_lng, last_seen_at FROM riders')
      .all() as unknown as Pick<
      RiderRecord,
      'id' | 'capacity' | 'active_orders_count' | 'is_online' | 'last_lat' | 'last_lng' | 'last_seen_at'
    >[];

    const now = Date.now();
    for (const row of rows) {
      if (row.last_lat !== null && row.last_lng !== null && row.last_seen_at !== null) {
        const alive = row.is_online === 1 && now - row.last_seen_at <= this.offlineTtlMs;
        this.riders.set(row.id, {
          riderId: row.id,
          lat: row.last_lat,
          lng: row.last_lng,
          lastSeenAt: row.last_seen_at,
          isOnline: alive,
          capacity: row.capacity,
          activeOrdersCount: row.active_orders_count,
        });
        this.setGridCell(row.id, row.last_lat, row.last_lng);
      }
    }
  }

  public startOfflineSweep(intervalMs = 5000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweepOfflineRiders();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  public stopOfflineSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public updateLocation(riderId: string, lat: number, lng: number, now = Date.now()): RiderLocationEntry {
    const row = this.db.db
      .prepare('SELECT capacity, active_orders_count FROM riders WHERE id = ?')
      .get(riderId) as { capacity: number; active_orders_count: number } | undefined;

    if (!row) {
      throw new Error(`Rider ${riderId} not found`);
    }

    this.db.db
      .prepare(
        'UPDATE riders SET is_online = 1, last_lat = ?, last_lng = ?, last_seen_at = ? WHERE id = ?'
      )
      .run(lat, lng, now, riderId);

    const entry: RiderLocationEntry = {
      riderId,
      lat,
      lng,
      lastSeenAt: now,
      isOnline: true,
      capacity: row.capacity,
      activeOrdersCount: row.active_orders_count,
    };

    this.riders.set(riderId, entry);
    this.setGridCell(riderId, lat, lng);
    return entry;
  }

  public syncRiderCapacity(riderId: string): void {
    const row = this.db.db
      .prepare('SELECT capacity, active_orders_count, is_online, last_lat, last_lng, last_seen_at FROM riders WHERE id = ?')
      .get(riderId) as
      | Pick<RiderRecord, 'capacity' | 'active_orders_count' | 'is_online' | 'last_lat' | 'last_lng' | 'last_seen_at'>
      | undefined;

    if (!row) return;
    const existing = this.riders.get(riderId);
    if (existing) {
      existing.capacity = row.capacity;
      existing.activeOrdersCount = row.active_orders_count;
      existing.isOnline = row.is_online === 1;
    } else if (row.last_lat !== null && row.last_lng !== null && row.last_seen_at !== null) {
      this.riders.set(riderId, {
        riderId,
        lat: row.last_lat,
        lng: row.last_lng,
        lastSeenAt: row.last_seen_at,
        isOnline: row.is_online === 1,
        capacity: row.capacity,
        activeOrdersCount: row.active_orders_count,
      });
      this.setGridCell(riderId, row.last_lat, row.last_lng);
    }
  }

  public getLocation(riderId: string, now = Date.now()): RiderLocationEntry | null {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (now - entry.lastSeenAt > this.offlineTtlMs) {
      entry.isOnline = false;
    }
    return entry;
  }

  public sweepOfflineRiders(now = Date.now()): string[] {
    const wentOffline: string[] = [];
    const cutoff = now - this.offlineTtlMs;

    for (const entry of this.riders.values()) {
      if (entry.isOnline && entry.lastSeenAt < cutoff) {
        entry.isOnline = false;
        wentOffline.push(entry.riderId);
      }
    }

    if (wentOffline.length > 0) {
      this.db.db
        .prepare('UPDATE riders SET is_online = 0 WHERE is_online = 1 AND last_seen_at < ?')
        .run(cutoff);
    }

    return wentOffline;
  }

  public countAvailableRiders(now = Date.now()): number {
    let count = 0;
    const cutoff = now - this.offlineTtlMs;
    for (const entry of this.riders.values()) {
      if (entry.isOnline && entry.lastSeenAt >= cutoff && entry.activeOrdersCount < entry.capacity) {
        count++;
      }
    }
    return count;
  }

  /**
   * Finds nearest online riders with available capacity within radiusKm.
   * Idle riders (activeOrdersCount === 0) are ranked ahead of batched riders (activeOrdersCount > 0)
   * unless a batched rider is significantly closer.
   */
  public findNearestAvailableRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    excludeRiderIds: Set<string> = new Set(),
    now = Date.now()
  ): NearbyRiderCandidate[] {
    const cutoff = now - this.offlineTtlMs;
    const cellSpan = Math.max(1, Math.ceil(radiusKm / 5));
    const centerLatBucket = Math.floor(lat / 0.05);
    const centerLngBucket = Math.floor(lng / 0.05);

    const candidates: NearbyRiderCandidate[] = [];

    for (let dLat = -cellSpan; dLat <= cellSpan; dLat++) {
      for (let dLng = -cellSpan; dLng <= cellSpan; dLng++) {
        const bucket = this.grid.get(`${centerLatBucket + dLat}:${centerLngBucket + dLng}`);
        if (!bucket) continue;

        for (const riderId of bucket) {
          if (excludeRiderIds.has(riderId)) continue;
          const entry = this.riders.get(riderId);
          if (!entry) continue;
          if (!entry.isOnline || entry.lastSeenAt < cutoff) continue;
          if (entry.activeOrdersCount >= entry.capacity) continue;

          const distanceKm = haversineKm(lat, lng, entry.lat, entry.lng);
          if (distanceKm <= radiusKm) {
            candidates.push({
              riderId: entry.riderId,
              lat: entry.lat,
              lng: entry.lng,
              distanceKm,
              capacity: entry.capacity,
              activeOrdersCount: entry.activeOrdersCount,
              isBatched: entry.activeOrdersCount > 0,
            });
          }
        }
      }
    }

    // Sort: prefer idle riders, then by distance; batched riders get a +1.0km effective penalty
    // so they are chosen when they are nearby or when idle riders are exhausted.
    candidates.sort((a, b) => {
      const scoreA = a.distanceKm + (a.isBatched ? 1.0 : 0);
      const scoreB = b.distanceKm + (b.isBatched ? 1.0 : 0);
      return scoreA - scoreB;
    });

    return candidates;
  }
}
