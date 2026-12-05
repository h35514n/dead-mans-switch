ALTER TABLE switch_state ADD COLUMN policy_json TEXT;
ALTER TABLE outbox ADD COLUMN to_name TEXT;
ALTER TABLE outbox ADD COLUMN subject TEXT;
