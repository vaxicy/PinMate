CREATE TABLE IF NOT EXISTS accounts (
  email              TEXT PRIMARY KEY,
  credits            INTEGER DEFAULT 0,
  signup_bonus_left  INTEGER DEFAULT 5,
  daily_free_left    INTEGER DEFAULT 0,
  daily_free_date    TEXT,
  created_at         INTEGER
);

CREATE TABLE IF NOT EXISTS devices (
  device             TEXT PRIMARY KEY,
  signup_bonus_left  INTEGER DEFAULT 5,
  daily_free_left    INTEGER DEFAULT 0,
  daily_free_date    TEXT,
  email              TEXT,
  created_at         INTEGER
);

CREATE TABLE IF NOT EXISTS orders (
  paypal_order_id    TEXT PRIMARY KEY,
  email              TEXT,
  pack_id            TEXT,
  credits            INTEGER,
  amount_usd         REAL,
  status             TEXT,
  credited           INTEGER DEFAULT 0,
  created_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);

CREATE TABLE IF NOT EXISTS usage_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT,
  device      TEXT,
  model       TEXT,
  tokens      INTEGER,
  ai_cost_cny REAL,
  created_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_email ON usage_logs(email);

CREATE TABLE IF NOT EXISTS op_dedup (
  op TEXT PRIMARY KEY,
  created_at INTEGER
);
