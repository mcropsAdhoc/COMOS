-- M0 foundations: currency table and append-only, hash-chained audit log.

CREATE TABLE currency (
  code        char(3) PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  decimals    smallint NOT NULL CHECK (decimals BETWEEN 0 AND 4),
  name        text NOT NULL
);

-- Must match packages/shared/src/currency.ts (a test enforces this).
INSERT INTO currency (code, decimals, name) VALUES
  ('UGX', 0, 'Ugandan shilling'),
  ('RWF', 0, 'Rwandan franc'),
  ('KES', 2, 'Kenyan shilling'),
  ('TZS', 2, 'Tanzanian shilling'),
  ('USD', 2, 'US dollar'),
  ('EUR', 2, 'Euro');

CREATE TABLE audit_event (
  seq          bigserial PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     text,
  actor_role   text,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash    text,
  hash         text NOT NULL UNIQUE
);
CREATE INDEX audit_event_entity_idx ON audit_event (entity_type, entity_id, seq);

-- R6 spirit applied to audit: rows are never changed or removed. Corrections are new events.
CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END $$;

CREATE TRIGGER audit_event_no_update BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
