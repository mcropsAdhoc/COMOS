-- M4: netting batches, residual transfers, partner settlement accounts (two-person), rail costs, statements and reconciliation,
-- plus a least-privilege split of database roles: tenants (mnada_app) get a short explicit list; staff work as mnada_staff.

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mnada_staff') THEN CREATE ROLE mnada_staff NOLOGIN; END IF;
END $$;

-- ---------------------------------------------------------------- when a payment was paid (netting windows use it)
ALTER TABLE payment ADD COLUMN paid_at timestamptz;
CREATE FUNCTION payment_paid_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'PAID' AND OLD.state <> 'PAID' THEN NEW.paid_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_paid_at BEFORE UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION payment_paid_at();

-- ---------------------------------------------------------------- payment limits are per currency
-- A user who approves payments in UGX and in KES needs a limit in each. The single limit on membership is superseded.
CREATE TABLE membership_limit (
  membership_id uuid NOT NULL REFERENCES membership(id),
  currency      char(3) NOT NULL REFERENCES currency(code),
  amount        bigint NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (membership_id, currency)
);
INSERT INTO membership_limit (membership_id, currency, amount) SELECT id, limit_currency, payment_limit FROM membership WHERE payment_limit IS NOT NULL;
ALTER TABLE membership_limit ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON membership_limit TO mnada_app USING (EXISTS (SELECT 1 FROM membership m WHERE m.id = membership_limit.membership_id AND app_scope_ok(m.organisation_id)));
CREATE POLICY staff ON membership_limit TO mnada_staff USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------- idempotency records belong to a tenant
ALTER TABLE idempotency_record ADD COLUMN organisation_id uuid;

-- ---------------------------------------------------------------- partner settlement accounts: two-person (plan §9)
CREATE TABLE partner_account (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_key     text NOT NULL,
  currency        char(3) NOT NULL REFERENCES currency(code),
  account_details bytea NOT NULL,             -- ciphertext, AAD = 'partner_account:<id>'
  key_id          text NOT NULL,
  entered_by      text NOT NULL,
  confirmed_by    text,
  confirmed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE FUNCTION partner_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'partner accounts are never deleted; enter a replacement' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.adapter_key <> OLD.adapter_key OR NEW.currency <> OLD.currency OR NEW.account_details <> OLD.account_details
     OR NEW.key_id <> OLD.key_id OR NEW.entered_by <> OLD.entered_by THEN
    RAISE EXCEPTION 'partner account details are immutable; enter a replacement' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by THEN
    RAISE EXCEPTION 'already confirmed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER partner_account_guard BEFORE UPDATE OR DELETE ON partner_account FOR EACH ROW EXECUTE FUNCTION partner_account_guard();

-- ---------------------------------------------------------------- rail costs (configuration)
CREATE TABLE rail_cost (
  rail   text PRIMARY KEY CHECK (rail IN ('bank','papss','stablecoin')),
  bps    integer NOT NULL CHECK (bps BETWEEN 0 AND 1000),
  fixed  bigint NOT NULL DEFAULT 0 CHECK (fixed >= 0)
);

-- ---------------------------------------------------------------- netting
CREATE TABLE netting_batch (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_a        text NOT NULL,
  partner_b        text NOT NULL,
  currency_a       char(3) NOT NULL REFERENCES currency(code),
  currency_b       char(3) NOT NULL REFERENCES currency(code),
  window_start     timestamptz,
  window_end       timestamptz NOT NULL,
  state            text NOT NULL DEFAULT 'computed' CHECK (state IN ('computed','residual_pending','residual_review','residual_instructed','settled','needs_attention')),
  gross_a_to_b     bigint NOT NULL,
  gross_b_to_a     bigint NOT NULL,
  offset_amount    bigint NOT NULL,
  residual_amount  bigint NOT NULL,
  offset_bps       integer NOT NULL,
  creditor         char(1) CHECK (creditor IN ('A','B')),
  position_a       bigint NOT NULL,
  position_b       bigint NOT NULL,
  item_count       integer NOT NULL,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz,
  CHECK (partner_a < partner_b),
  CHECK (offset_amount + residual_amount = GREATEST(gross_a_to_b, gross_b_to_a))
);
CREATE TABLE netting_item (
  batch_id     uuid NOT NULL REFERENCES netting_batch(id),
  payment_id   uuid NOT NULL UNIQUE REFERENCES payment(id),     -- a payment is netted at most once, ever
  side         text NOT NULL CHECK (side IN ('a_to_b','b_to_a')),
  source_net   bigint NOT NULL CHECK (source_net > 0),
  dest_amount  bigint NOT NULL CHECK (dest_amount > 0),
  PRIMARY KEY (batch_id, payment_id)
);
CREATE TRIGGER netting_item_append_only BEFORE UPDATE OR DELETE ON netting_item FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE FUNCTION netting_batch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'netting batches are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.gross_a_to_b <> OLD.gross_a_to_b OR NEW.gross_b_to_a <> OLD.gross_b_to_a OR NEW.offset_amount <> OLD.offset_amount
     OR NEW.residual_amount <> OLD.residual_amount OR NEW.position_a <> OLD.position_a OR NEW.position_b <> OLD.position_b
     OR NEW.partner_a <> OLD.partner_a OR NEW.partner_b <> OLD.partner_b OR NEW.item_count <> OLD.item_count THEN
    RAISE EXCEPTION 'a netting batch''s figures are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = 'settled' AND NEW.state <> 'settled' THEN RAISE EXCEPTION 'a settled batch stays settled' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER netting_batch_guard BEFORE UPDATE OR DELETE ON netting_batch FOR EACH ROW EXECUTE FUNCTION netting_batch_guard();

-- The residual transfer between partners that settles a batch (rebalancing).
CREATE TABLE settlement_transfer (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id            uuid NOT NULL UNIQUE REFERENCES netting_batch(id),
  rail                text NOT NULL,
  debtor_adapter      text NOT NULL,
  creditor_adapter    text NOT NULL,
  debtor_currency     char(3) NOT NULL REFERENCES currency(code),
  creditor_currency   char(3) NOT NULL REFERENCES currency(code),
  amount              bigint NOT NULL CHECK (amount > 0),          -- credited to the creditor, in its currency
  debtor_position     bigint NOT NULL CHECK (debtor_position > 0), -- the debtor's own-currency position being closed
  estimated_debit     bigint NOT NULL CHECK (estimated_debit > 0), -- at the rate when netting ran
  fx_tolerance_bps    integer NOT NULL DEFAULT 100,
  policy_version      text NOT NULL,
  idempotency_key     text NOT NULL UNIQUE,
  external_ref        text,
  state               text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','review','submitted','succeeded','failed','amount_mismatch')),
  settled_amount      bigint,
  debited_amount      bigint,
  attempts            integer NOT NULL DEFAULT 0,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION settlement_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settlement transfers are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.batch_id <> OLD.batch_id OR NEW.amount <> OLD.amount OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.debtor_adapter <> OLD.debtor_adapter OR NEW.creditor_adapter <> OLD.creditor_adapter OR NEW.rail <> OLD.rail THEN
    RAISE EXCEPTION 'settlement transfer identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.external_ref IS NOT NULL AND NEW.external_ref IS DISTINCT FROM OLD.external_ref THEN
    RAISE EXCEPTION 'external reference is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state IN ('succeeded','failed') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'transfer is already %', OLD.state USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER settlement_transfer_guard BEFORE UPDATE OR DELETE ON settlement_transfer FOR EACH ROW EXECUTE FUNCTION settlement_transfer_guard();

-- ---------------------------------------------------------------- statements and reconciliation
CREATE TABLE statement_import (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_key text NOT NULL,
  period_from timestamptz NOT NULL,
  period_to   timestamptz NOT NULL,
  line_count  integer NOT NULL,
  new_lines   integer NOT NULL,
  imported_by text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE statement_line (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id           uuid NOT NULL REFERENCES statement_import(id),
  adapter_key         text NOT NULL,
  external_ref        text NOT NULL,
  idempotency_key     text,
  direction           text NOT NULL CHECK (direction IN ('in','out')),
  amount              bigint NOT NULL CHECK (amount > 0),
  currency            char(3) NOT NULL REFERENCES currency(code),
  occurred_at         timestamptz NOT NULL,
  description         text NOT NULL DEFAULT '',
  match_state         text NOT NULL DEFAULT 'unmatched' CHECK (match_state IN ('unmatched','matched','exception')),
  matched_kind        text,
  matched_id          uuid,
  imported_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (adapter_key, external_ref)          -- re-importing a statement never duplicates a line
);
CREATE FUNCTION statement_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement lines are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.adapter_key <> OLD.adapter_key OR NEW.external_ref <> OLD.external_ref OR NEW.direction <> OLD.direction
     OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency OR NEW.occurred_at <> OLD.occurred_at THEN
    RAISE EXCEPTION 'statement line content is immutable: what the partner reported stays as reported' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.match_state = 'matched' AND NEW.match_state <> 'matched' THEN RAISE EXCEPTION 'a matched line stays matched' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER statement_line_guard BEFORE UPDATE OR DELETE ON statement_line FOR EACH ROW EXECUTE FUNCTION statement_line_guard();

-- ---------------------------------------------------------------- roles: least privilege
-- Tenants (mnada_app) get a short explicit list. Everything else, including the ledger, the exception queue, webhooks,
-- netting and statements, is simply not theirs. Staff (mnada_staff) work through explicit policies and broad grants.
ALTER TABLE reservation ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON reservation TO mnada_app USING (EXISTS (SELECT 1 FROM payment p WHERE p.id = reservation.payment_id AND app_scope_ok(p.organisation_id)));
ALTER TABLE idempotency_record ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON idempotency_record TO mnada_app USING (app_scope_ok(organisation_id)) WITH CHECK (app_scope_ok(organisation_id));

DO $$ DECLARE s text := current_schema(); t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payment','beneficiary','organisation','membership','quote','rail_transfer','reservation','idempotency_record'] LOOP
    EXECUTE format('CREATE POLICY staff ON %I.%I TO mnada_staff USING (true) WITH CHECK (true)', s, t);
  END LOOP;

  -- tenant role: reset, then grant only what tenant-scoped code and the triggers it fires need
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM mnada_app', s);
  FOREACH t IN ARRAY ARRAY['payment','beneficiary','organisation','membership','membership_limit','quote','reservation','corridor','partner','feature_flag','payment_transition_rule','currency'] LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO mnada_app', s, t);
  END LOOP;
  EXECUTE format('GRANT INSERT, UPDATE ON %I.payment TO mnada_app', s);
  EXECUTE format('GRANT INSERT ON %I.beneficiary TO mnada_app', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.idempotency_record TO mnada_app', s);
  EXECUTE format('GRANT INSERT ON %I.outbox TO mnada_app', s);
  EXECUTE format('GRANT SELECT (dedupe_key) ON %I.outbox TO mnada_app', s);   -- ON CONFLICT (dedupe_key) needs it; payloads stay private
  EXECUTE format('GRANT INSERT ON %I.audit_event TO mnada_app', s);
  EXECUTE format('GRANT SELECT (seq, hash) ON %I.audit_event TO mnada_app', s);
  -- approvals: the policy engine needs dates and confirmations, never the evidence file
  EXECUTE format('GRANT SELECT (id, country, rail, reference, valid_from, valid_to, entered_by, confirmed_by, confirmed_at, revoked_by, revoked_at) ON %I.approval TO mnada_app', s);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO mnada_staff', s);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO mnada_app, mnada_staff', s);

  -- staff role: broad, minus configuration that changes only through migrations or seeds until admin flows exist
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA %I TO mnada_staff', s);
  EXECUTE format('REVOKE INSERT, UPDATE ON %I.feature_flag, %I.corridor, %I.partner, %I.rail_cost FROM mnada_staff', s, s, s, s);
END $$;
