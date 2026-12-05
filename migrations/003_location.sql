ALTER TABLE switch_state ADD COLUMN location_lat REAL;
ALTER TABLE switch_state ADD COLUMN location_lon REAL;
ALTER TABLE switch_state ADD COLUMN location_accuracy REAL;
ALTER TABLE switch_state ADD COLUMN location_fix_at_ms INTEGER;
ALTER TABLE switch_state ADD COLUMN location_received_at_ms INTEGER;
ALTER TABLE switch_state ADD COLUMN location_revoked_at INTEGER;
