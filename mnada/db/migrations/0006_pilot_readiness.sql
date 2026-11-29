-- M6: alerts, integrity runs, automated drill evidence, adapter conformance results, and go-live readiness evidence.
-- Everything here is staff-only: tenants have no grants on these tables.

CREATE TABLE alert_event (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                 text NOT NULL,                       -- stable identity of the condition, e.g. payout_unknown
  severity            text NOT NULL CHECK (severity IN ('critical','warning')),
  title               text NOT NULL,
  detail              jsonb NOT NULL DEFAULT '{}'::jsonb,  -- ids, counts and ages only: never names, amounts of customers, or account data
  runbook             text NOT NULL,
  first_seen          timestamptz NOT NULL DEFAULT now(),
  last_seen           timestamptz NOT NULL DEFAULT now(),
  resolved_at         timestamptz,
  notified_at         timestamptz,
  resolved_notified_at timestamptz
);
CREATE UNIQUE INDEX alert_event_one_active ON alert_event (key) WHERE resolved_at IS NULL;
CREATE INDEX alert_event_recent ON alert_event (first_seen DESC);
CREATE TRIGGER alert_event_no_delete BEFORE DELETE ON alert_event FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE integrity_run (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at           timestamptz NOT NULL DEFAULT now(),
  ok           boolean NOT NULL,
  checks       jsonb NOT NULL,
  duration_ms  integer NOT NULL
);
CREATE TRIGGER integrity_run_append_only BEFORE UPDATE OR DELETE ON integrity_run FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Evidence produced by running something: a restore drill, a rehearsal, a load test. Never edited.
CREATE TABLE drill_run (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('restore_drill','unknown_payout_rehearsal','load_test')),
  at           timestamptz NOT NULL DEFAULT now(),
  ok           boolean NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_by  text NOT NULL DEFAULT 'system'
);
CREATE TRIGGER drill_run_append_only BEFORE UPDATE OR DELETE ON drill_run FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE adapter_conformance (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_key    text NOT NULL,
  suite_version  text NOT NULL,
  at             timestamptz NOT NULL DEFAULT now(),
  ok             boolean NOT NULL,
  details        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TRIGGER adapter_conformance_append_only BEFORE UPDATE OR DELETE ON adapter_conformance FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- Documents that only people can produce: a legal opinion, partner agreements, a penetration test report, the three go-live
-- sign-offs. The system stores a reference and a hash of the document, never the document. One person enters, a different one confirms.
CREATE TABLE readiness_evidence (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('legal_opinion','partner_agreement','signoff_legal','signoff_compliance','signoff_technical','pentest_report','data_location_decision','screening_provider_decision','incident_contacts')),
  scope         text,                                        -- for example a partner key, or a country
  reference     text NOT NULL,                               -- where the document is kept
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  summary       text NOT NULL DEFAULT '',
  signer        text NOT NULL,                               -- whose document or sign-off this is
  valid_until   date,
  entered_by    text NOT NULL,
  confirmed_by  text,
  confirmed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (kind <> 'partner_agreement' OR scope IS NOT NULL)
);
CREATE FUNCTION readiness_evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'evidence is never deleted; enter a replacement' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.kind <> OLD.kind OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.reference <> OLD.reference OR NEW.sha256 <> OLD.sha256
     OR NEW.signer <> OLD.signer OR NEW.valid_until IS DISTINCT FROM OLD.valid_until OR NEW.entered_by <> OLD.entered_by OR NEW.summary <> OLD.summary THEN
    RAISE EXCEPTION 'evidence content is immutable; enter a replacement' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by THEN
    RAISE EXCEPTION 'already confirmed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER readiness_evidence_guard BEFORE UPDATE OR DELETE ON readiness_evidence FOR EACH ROW EXECUTE FUNCTION readiness_evidence_guard();

DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.alert_event, %I.integrity_run, %I.drill_run, %I.adapter_conformance, %I.readiness_evidence TO mnada_staff', s, s, s, s, s);
END $$;
