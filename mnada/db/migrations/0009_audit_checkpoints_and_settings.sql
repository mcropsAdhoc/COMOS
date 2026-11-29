-- M10: (1) audit chain checkpoints, so routine verification reads only what is new; (2) stablecoin tolerances as two-person-approved configuration.

CREATE TABLE audit_checkpoint (
  seq         bigint PRIMARY KEY,          -- the audit event this checkpoint vouches for
  hash        text NOT NULL,
  full_check  boolean NOT NULL,            -- true when the whole chain up to seq was re-verified from the start
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER audit_checkpoint_append_only BEFORE UPDATE OR DELETE ON audit_checkpoint FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE stablecoin_setting (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  max_depeg_bps  integer NOT NULL CHECK (max_depeg_bps BETWEEN 1 AND 500),
  confirm_seconds integer NOT NULL CHECK (confirm_seconds BETWEEN 60 AND 86400),
  valid_from     timestamptz NOT NULL,
  reason         text NOT NULL CHECK (length(reason) >= 10),
  entered_by     text NOT NULL,
  confirmed_by   text,
  confirmed_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
-- Only the confirmation columns may ever change, and only once.
CREATE FUNCTION stablecoin_setting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settings are never deleted: enter a new one' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.max_depeg_bps <> OLD.max_depeg_bps OR NEW.confirm_seconds <> OLD.confirm_seconds OR NEW.valid_from <> OLD.valid_from OR NEW.entered_by <> OLD.entered_by OR NEW.reason <> OLD.reason THEN
    RAISE EXCEPTION 'a setting cannot be edited: enter a new one' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by THEN RAISE EXCEPTION 'already confirmed' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stablecoin_setting_guard BEFORE UPDATE OR DELETE ON stablecoin_setting FOR EACH ROW EXECUTE FUNCTION stablecoin_setting_guard();

DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.audit_checkpoint TO mnada_staff', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.stablecoin_setting TO mnada_staff', s);
END $$;
