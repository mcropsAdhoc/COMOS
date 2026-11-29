-- M11: (1) a rate limit that holds across several API processes; (2) two-person closure of a stablecoin attempt that is stuck.

CREATE TABLE rate_window (
  key           text NOT NULL,
  window_start  timestamptz NOT NULL,
  hits          integer NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

-- A person says, in writing, that a provider has confirmed a stablecoin transfer will never execute although the provider's own API still shows it as live.
-- A different administrator must agree. The system still asks the provider first and refuses if it reports the transfer as paid.
CREATE TABLE attempt_closure (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id    uuid NOT NULL REFERENCES settlement_attempt(id),
  evidence      text NOT NULL CHECK (length(evidence) >= 30),   -- what the provider said, who said it, when, and where it is kept
  entered_by    text NOT NULL,
  confirmed_by  text,
  confirmed_at  timestamptz,
  outcome       text CHECK (outcome IN ('closed','refused')),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE UNIQUE INDEX attempt_closure_one_open ON attempt_closure (attempt_id) WHERE outcome IS NULL;
CREATE FUNCTION attempt_closure_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'closures are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.attempt_id <> OLD.attempt_id OR NEW.evidence <> OLD.evidence OR NEW.entered_by <> OLD.entered_by THEN
    RAISE EXCEPTION 'a closure request cannot be edited' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.outcome IS NOT NULL THEN RAISE EXCEPTION 'this closure has already been decided' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attempt_closure_guard BEFORE UPDATE OR DELETE ON attempt_closure FOR EACH ROW EXECUTE FUNCTION attempt_closure_guard();

DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.rate_window TO mnada_staff', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.attempt_closure TO mnada_staff', s);
END $$;
