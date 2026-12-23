import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL, diet TEXT NOT NULL DEFAULT 'veg', allergens TEXT NOT NULL DEFAULT '[]',
  budget INTEGER NOT NULL DEFAULT 500, city TEXT NOT NULL, address_text TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  is_eval INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisines TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  rating REAL NOT NULL, description TEXT NOT NULL DEFAULT '', is_open_flag INTEGER, open_hour REAL NOT NULL DEFAULT 10, close_hour REAL NOT NULL DEFAULT 23
);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  cuisine TEXT NOT NULL, price INTEGER NOT NULL, veg_type TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain INTEGER NOT NULL DEFAULT 0, spice INTEGER NOT NULL DEFAULT 0, allergens TEXT, prep_time INTEGER NOT NULL,
  rating REAL NOT NULL DEFAULT 4, available INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_dishes_rest ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS carts (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, restaurant_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, dish_id TEXT NOT NULL REFERENCES dishes(id), qty INTEGER NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, cart_hash TEXT NOT NULL, total INTEGER NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, restaurant_id TEXT NOT NULL,
  status TEXT NOT NULL, items TEXT NOT NULL, subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL, gst INTEGER NOT NULL, total INTEGER NOT NULL,
  address_text TEXT NOT NULL, prep_minutes INTEGER NOT NULL, travel_minutes INTEGER NOT NULL, placed_at INTEGER NOT NULL, cancel_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE TABLE IF NOT EXISTS order_events (order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, status TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(order_id, status));
`;

let db: DatabaseSync | null = null;

export function openDb(path: string = config.dbPath): DatabaseSync {
  if (db) { try { db.close(); } catch { /* already closed */ } }
  db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL;');
  db.exec(SCHEMA);
  return db;
}
export function getDb(): DatabaseSync { return db ?? openDb(); }

/** Run fn inside one write transaction; the confirmation->order step relies on this for atomicity. */
export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
}
export const q = {
  get: <T = any>(sql: string, ...p: any[]): T | undefined => getDb().prepare(sql).get(...p) as T | undefined,
  all: <T = any>(sql: string, ...p: any[]): T[] => getDb().prepare(sql).all(...p) as T[],
  run: (sql: string, ...p: any[]) => getDb().prepare(sql).run(...p),
};
