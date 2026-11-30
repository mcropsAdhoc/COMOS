-- M20: (1) an optional invoice reference and amount on a payment, so reuse and mismatch can be checked; (2) reviewers' verdicts on advisory flags, so the flags
-- can be measured. Both are advisory inputs: neither changes what a payment may do.

ALTER TABLE payment ADD COLUMN invoice_reference text CHECK (invoice_reference ~ '^[A-Za-z0-9._/ -]{1,60}$');
ALTER TABLE payment ADD COLUMN invoice_amount bigint CHECK (invoice_amount > 0);
CREATE INDEX payment_invoice_idx ON payment (organisation_id, lower(regexp_replace(invoice_reference, '[^A-Za-z0-9]', '', 'g'))) WHERE invoice_reference IS NOT NULL;

-- What a payment says it pays is part of what was approved: it is fixed at creation.
CREATE FUNCTION payment_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.invoice_reference IS DISTINCT FROM OLD.invoice_reference OR NEW.invoice_amount IS DISTINCT FROM OLD.invoice_amount THEN
    RAISE EXCEPTION 'the invoice a payment pays cannot be changed after it is created' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_invoice_guard BEFORE UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION payment_invoice_guard();

-- A person's verdict on an advisory flag. Append-only; the latest verdict for an insight is the one that counts, and earlier ones stay on the record.
CREATE TABLE insight_feedback (
  id          bigserial PRIMARY KEY,
  insight_id  bigint NOT NULL REFERENCES insight(id),
  verdict     text NOT NULL CHECK (verdict IN ('useful','not_useful')),
  note        text NOT NULL CHECK (length(note) >= 5),
  reviewer    text NOT NULL,
  sampled     boolean NOT NULL DEFAULT false,       -- true when the reviewer was looking at a payment from the random audit sample, not at a flag
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER insight_feedback_append_only BEFORE UPDATE OR DELETE ON insight_feedback FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE INDEX insight_feedback_insight_idx ON insight_feedback (insight_id, id DESC);
DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.insight_feedback TO mnada_staff', s);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.insight_feedback_id_seq TO mnada_staff', s);
END $$;
