CREATE TABLE IF NOT EXISTS location_fixes (
  fix_at_ms INTEGER PRIMARY KEY,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  accuracy REAL,
  received_at_ms INTEGER NOT NULL
);
