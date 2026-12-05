CREATE TABLE IF NOT EXISTS switch_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('unarmed', 'armed', 'released')),
  cycle_id TEXT,
  last_checkin_at INTEGER,
  prompt_sent_at INTEGER,
  reminder_sent_at INTEGER,
  reminder_email_sent_at INTEGER,
  release_started_at INTEGER,
  release_payload TEXT,
  release_recipients_json TEXT,
  policy_json TEXT,
  location_lat REAL,
  location_lon REAL,
  location_accuracy REAL,
  location_fix_at_ms INTEGER,
  location_received_at_ms INTEGER,
  location_revoked_at INTEGER
);
INSERT OR IGNORE INTO switch_state (id, status) VALUES (1, 'unarmed');

CREATE TABLE IF NOT EXISTS location_fixes (
  fix_at_ms INTEGER PRIMARY KEY,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  accuracy REAL,
  received_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  to_name TEXT,
  sender TEXT,
  subject TEXT,
  payload TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'retry', 'accepted', 'delivered', 'bounced', 'failed', 'uncertain')),
  email_id TEXT,
  first_attempt_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (cycle_id, recipient)
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS outbox_email ON outbox (email_id);

CREATE TABLE IF NOT EXISTS email_events (
  event_id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS email_events_email ON email_events (email_id);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed')),
  lease_until INTEGER NOT NULL
);
