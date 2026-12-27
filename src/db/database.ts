import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class AppDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1),
        active_orders_count INTEGER NOT NULL DEFAULT 0 CHECK (active_orders_count >= 0),
        is_online INTEGER NOT NULL DEFAULT 0,
        last_lat REAL,
        last_lng REAL,
        last_seen_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS restaurants (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        rider_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
        items_json TEXT NOT NULL,
        total REAL NOT NULL,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        promised_eta_seconds INTEGER NOT NULL DEFAULT 1800,
        placed_at INTEGER NOT NULL,
        accepted_at INTEGER,
        ready_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (key, actor_id)
      );

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
        attempt_number INTEGER NOT NULL,
        distance_km REAL NOT NULL,
        is_batched INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id);
      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);
      CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);
    `);
  }

  /**
   * Executes a callback inside an immediate SQLite write transaction.
   * Serializes concurrent write/accept operations to guarantee zero double-assignment.
   */
  public runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error if transaction already closed
      }
      throw err;
    }
  }

  public recordOrderEvent(orderId: string, eventType: string, payload: unknown, now = Date.now()): void {
    this.db
      .prepare(
        'INSERT INTO order_events (order_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(orderId, eventType, JSON.stringify(payload), now);
  }

  public close(): void {
    this.db.close();
  }
}
