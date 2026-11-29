-- M3: quotes, fee schedule (two-person), rail transfers, webhook dedupe, ops exceptions,
-- "funds received" as its own fact, and stronger payment guards (R4: funding confirmed before reservation).

-- ---------------------------------------------------------------- fees are configuration, with two-person change control
CREATE TABLE fee_schedule (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_country       char(2),                         -- null = default for every corridor
  destination_country  char(2),
  bps                  integer NOT NULL CHECK (bps BETWEEN 0 AND 1000),
  valid_from           timestamptz NOT NULL,
  entered_by           text NOT NULL,
  confirmed_by         text,
  confirmed_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK ((source_country IS NULL) = (destination_country IS NULL)),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE FUNCTION fee_schedule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'fee schedule rows are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.bps <> OLD.bps OR NEW.valid_from <> OLD.valid_from OR NEW.entered_by <> OLD.entered_by
     OR NEW.source_country IS DISTINCT FROM OLD.source_country OR NEW.destination_country IS DISTINCT FROM OLD.destination_country THEN
    RAISE EXCEPTION 'fee content is immutable; enter a new row' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by THEN
    RAISE EXCEPTION 'fee is already confirmed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fee_schedule_guard BEFORE UPDATE OR DELETE ON fee_schedule FOR EACH ROW EXECUTE FUNCTION fee_schedule_guard();

-- ---------------------------------------------------------------- quotes (append-only; a re-quote is a new row)
CREATE TABLE quote (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id       uuid NOT NULL REFERENCES payment(id),
  source_amount    bigint NOT NULL CHECK (source_amount > 0),
  source_currency  char(3) NOT NULL REFERENCES currency(code),
  fee_amount       bigint NOT NULL CHECK (fee_amount >= 0),
  net_amount       bigint NOT NULL CHECK (net_amount > 0),
  dest_amount      bigint NOT NULL CHECK (dest_amount > 0),
  dest_currency    char(3) NOT NULL REFERENCES currency(code),
  rate_text        text NOT NULL,             -- as provided, a decimal string of major units
  rate_num         numeric NOT NULL,          -- minor-unit ratio actually applied: dest_minor = net_minor * rate_num / rate_den
  rate_den         numeric NOT NULL,
  rate_source      text NOT NULL,
  rate_as_of       timestamptz NOT NULL,
  fee_bps          integer NOT NULL,
  rail             text NOT NULL,
  policy_version   text NOT NULL,
  source_partner   text NOT NULL,
  dest_partner     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  CHECK (source_amount = fee_amount + net_amount),
  CHECK (expires_at > created_at)
);
CREATE INDEX quote_payment_idx ON quote (payment_id, created_at);
CREATE TRIGGER quote_append_only BEFORE UPDATE OR DELETE ON quote FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER quote_no_truncate BEFORE TRUNCATE ON quote FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();

ALTER TABLE payment ADD COLUMN quote_id uuid REFERENCES quote(id);
ALTER TABLE payment ADD COLUMN funds_received_at timestamptz;
ALTER TABLE payment ADD COLUMN received_amount bigint CHECK (received_amount IS NULL OR received_amount > 0);
ALTER TABLE payment ADD CONSTRAINT payment_funds_pair CHECK ((funds_received_at IS NULL) = (received_amount IS NULL));

-- ---------------------------------------------------------------- reservations: a released one may be replaced
ALTER TABLE reservation DROP CONSTRAINT reservation_payment_id_pool_id_key;
CREATE UNIQUE INDEX reservation_one_live ON reservation (payment_id, pool_id) WHERE state IN ('active','consumed');

-- ---------------------------------------------------------------- rail transfers (every external instruction)
CREATE TABLE rail_transfer (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id       uuid NOT NULL REFERENCES payment(id),
  kind             text NOT NULL CHECK (kind IN ('collection','payout','refund')),
  rail             text NOT NULL,
  adapter_key      text NOT NULL,
  idempotency_key  text NOT NULL UNIQUE,
  external_ref     text,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','submitted','succeeded','failed','amount_mismatch')),
  amount           bigint NOT NULL CHECK (amount > 0),
  currency         char(3) NOT NULL REFERENCES currency(code),
  settled_amount   bigint,
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_id, kind)
);
-- Final outcomes are final: a late or conflicting report becomes an ops exception, never a silent flip.
CREATE FUNCTION rail_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'rail transfers are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.payment_id <> OLD.payment_id OR NEW.kind <> OLD.kind OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency OR NEW.adapter_key <> OLD.adapter_key THEN
    RAISE EXCEPTION 'rail transfer identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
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
CREATE TRIGGER rail_transfer_guard BEFORE UPDATE OR DELETE ON rail_transfer FOR EACH ROW EXECUTE FUNCTION rail_transfer_guard();

CREATE TABLE webhook_event (
  adapter_key   text NOT NULL,
  event_id      text NOT NULL,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  deliveries    integer NOT NULL DEFAULT 1,
  PRIMARY KEY (adapter_key, event_id)
);

CREATE TABLE ops_exception (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL,
  payment_id   uuid REFERENCES payment(id),
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  resolved_by  text,
  resolution   text
);

-- ---------------------------------------------------------------- organisation guard: an outage must not suspend a customer
-- A provider that gives no answer leaves screening 'unknown', which blocks payments (R5) but does not change the
-- organisation's verification. Only a hit or a review suspends it. The next successful screening heals 'unknown'.
CREATE OR REPLACE FUNCTION organisation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'organisations are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kyb_status <> 'pending' OR NEW.screening_status <> 'pending' THEN
      RAISE EXCEPTION 'an organisation starts unverified and unscreened' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.legal_name <> OLD.legal_name OR NEW.country <> OLD.country OR NEW.registration_number <> OLD.registration_number THEN
    RAISE EXCEPTION 'organisation identity fields are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.kyb_status <> OLD.kyb_status THEN
    IF NOT ((OLD.kyb_status, NEW.kyb_status) IN (('pending','in_review'),('in_review','verified'),('in_review','rejected'),
                                                  ('verified','suspended'),('suspended','verified'),('suspended','rejected'))) THEN
      RAISE EXCEPTION 'illegal KYB transition % -> %', OLD.kyb_status, NEW.kyb_status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kyb_status = 'verified' AND (NEW.screening_status <> 'clear' OR NEW.risk_tier = 'prohibited') THEN
      RAISE EXCEPTION 'R5: cannot verify an organisation that is not screened clear' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.kyb_status = 'verified' AND NEW.screening_status IN ('hit','review') THEN
    NEW.kyb_status := 'suspended';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- payment guard v3
CREATE OR REPLACE FUNCTION payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org record; ben record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' THEN RAISE EXCEPTION 'a payment must start in DRAFT' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.approver_id IS NOT NULL OR NEW.quote_id IS NOT NULL OR NEW.funds_received_at IS NOT NULL THEN
      RAISE EXCEPTION 'a payment starts without approver, quote or funds' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.beneficiary_id IS NOT NULL THEN
      SELECT organisation_id INTO ben FROM beneficiary WHERE id = NEW.beneficiary_id;
      IF NOT FOUND OR ben.organisation_id <> NEW.organisation_id THEN
        RAISE EXCEPTION 'beneficiary does not belong to this organisation' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW.rail = 'stablecoin' AND NOT stablecoin_permitted(NEW.source_country, NEW.destination_country, now()) THEN
      RAISE EXCEPTION 'R2: stablecoin is not approved for % -> %', NEW.source_country, NEW.destination_country USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.organisation_id <> OLD.organisation_id OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency
     OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.maker_id <> OLD.maker_id
     OR NEW.source_country <> OLD.source_country OR NEW.destination_country <> OLD.destination_country
     OR NEW.rail <> OLD.rail OR NEW.beneficiary_id IS DISTINCT FROM OLD.beneficiary_id THEN
    RAISE EXCEPTION 'payment organisation, amount, currency, parties, route and key are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.approver_id IS DISTINCT FROM OLD.approver_id THEN
    IF NEW.approver_id IS NOT NULL AND (OLD.approver_id IS NOT NULL OR NEW.state <> 'APPROVED') THEN
      RAISE EXCEPTION 'the approver is set once, together with approval' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- A new quote needs a fresh approval, so approval is cleared by (and only by) re-quoting.
    IF NEW.approver_id IS NULL AND NOT (NEW.state = 'QUOTED' AND NEW.quote_id IS DISTINCT FROM OLD.quote_id) THEN
      RAISE EXCEPTION 'approval is cleared only by a new quote' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF NEW.quote_id IS DISTINCT FROM OLD.quote_id AND NEW.state <> 'QUOTED' THEN
    RAISE EXCEPTION 'the quote can only change when the payment is (re)quoted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Funds received is its own fact, recorded once, in any state before it is refunded or reconciled.
  IF NEW.funds_received_at IS DISTINCT FROM OLD.funds_received_at OR NEW.received_amount IS DISTINCT FROM OLD.received_amount THEN
    IF OLD.funds_received_at IS NOT NULL THEN
      RAISE EXCEPTION 'funds received are recorded once' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF NEW.state = OLD.state THEN RETURN NEW; END IF;

  IF NOT EXISTS (SELECT 1 FROM payment_transition_rule WHERE from_state = OLD.state AND to_state = NEW.state) THEN
    RAISE EXCEPTION 'illegal payment transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state = 'ON_HOLD' THEN
    NEW.held_from := OLD.state;
  ELSIF OLD.state = 'ON_HOLD' THEN
    IF NEW.state = 'REJECTED' AND NEW.funds_received_at IS NOT NULL THEN
      RAISE EXCEPTION 'funded payment cannot be rejected directly; it needs a refund' USING ERRCODE = 'check_violation';
    ELSIF NEW.state = 'REFUND_PENDING' AND NEW.funds_received_at IS NULL THEN
      RAISE EXCEPTION 'payment held before funding has nothing to refund' USING ERRCODE = 'check_violation';
    ELSIF NEW.state NOT IN ('REJECTED','REFUND_PENDING') THEN
      IF NEW.state IS DISTINCT FROM OLD.held_from THEN
        RAISE EXCEPTION 'a held payment may only return to %', OLD.held_from USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.funds_received_at IS NOT NULL AND OLD.held_from NOT IN ('FUNDED','RESERVED') THEN
        RAISE EXCEPTION 'funds were received outside funding; the payment needs a refund' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.held_from := NULL;
  END IF;

  -- Quote rules. A held payment released back to a state keeps its quote; the driver expires it if it lapsed.
  IF NEW.state = 'QUOTED' AND OLD.state <> 'ON_HOLD' THEN
    IF NEW.quote_id IS NULL OR NOT EXISTS (SELECT 1 FROM quote q WHERE q.id = NEW.quote_id AND q.payment_id = NEW.id AND q.expires_at > now()) THEN
      RAISE EXCEPTION 'a payment is quoted only with a live quote of its own' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.state IN ('APPROVED','AWAITING_FUNDS') AND OLD.state <> 'ON_HOLD' AND NOT EXISTS (
       SELECT 1 FROM quote q WHERE q.id = NEW.quote_id AND q.payment_id = NEW.id AND q.expires_at > now()) THEN
    RAISE EXCEPTION 'the quote has expired or is missing; a new quote and fresh approval are needed' USING ERRCODE = 'check_violation';
  END IF;

  -- R4: funding must be confirmed (money received, in the full amount) before it counts as FUNDED.
  IF NEW.state = 'FUNDED' THEN
    IF NEW.funds_received_at IS NULL OR NEW.received_amount <> NEW.amount THEN
      RAISE EXCEPTION 'R4: funding is not confirmed in the full amount' USING ERRCODE = 'check_violation';
    END IF;
    NEW.funded_at := now();
  END IF;
  IF NEW.state = 'REFUND_PENDING' AND NEW.funds_received_at IS NULL THEN
    RAISE EXCEPTION 'nothing to refund: no funds were received' USING ERRCODE = 'check_violation';
  END IF;

  -- R5: no payment passes without completed business verification and screening.
  IF NEW.state IN ('SUBMITTED','QUOTED','APPROVED','PAYOUT_INSTRUCTED') THEN
    SELECT kyb_status, screening_status, risk_tier INTO org FROM organisation WHERE id = NEW.organisation_id;
    IF NOT FOUND OR org.kyb_status <> 'verified' OR org.screening_status <> 'clear' OR org.risk_tier = 'prohibited' THEN
      RAISE EXCEPTION 'R5: organisation is not verified and screened clear' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.state IN ('QUOTED','APPROVED','PAYOUT_INSTRUCTED') THEN
    SELECT screening_status INTO ben FROM beneficiary WHERE id = NEW.beneficiary_id;
    IF NEW.beneficiary_id IS NULL OR NOT FOUND OR ben.screening_status <> 'clear' THEN
      RAISE EXCEPTION 'R5: beneficiary is not screened clear' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.state = 'APPROVED' AND (NEW.approver_id IS NULL OR NEW.approver_id = NEW.maker_id) THEN
    RAISE EXCEPTION 'maker-checker: approval needs a second person (approver %, maker %)', NEW.approver_id, NEW.maker_id USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.rail = 'stablecoin' AND NEW.state IN ('QUOTED','APPROVED','RESERVED','PAYOUT_INSTRUCTED')
     AND NOT stablecoin_permitted(NEW.source_country, NEW.destination_country, now()) THEN
    RAISE EXCEPTION 'R2: stablecoin is not approved for % -> %', NEW.source_country, NEW.destination_country USING ERRCODE = 'check_violation';
  END IF;

  -- R4: no payout until destination liquidity is reserved.
  IF NEW.state IN ('RESERVED','PAYOUT_INSTRUCTED') AND NOT EXISTS (
       SELECT 1 FROM reservation WHERE payment_id = NEW.id AND state = 'active') THEN
    RAISE EXCEPTION 'R4: no active liquidity reservation for payment %', NEW.id USING ERRCODE = 'check_violation';
  END IF;

  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

INSERT INTO payment_transition_rule (from_state, to_state) VALUES ('EXPIRED','REFUND_PENDING');

-- grants for the application role (tables created after 0003's blanket grant)
DO $$ BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA %I TO mnada_app', current_schema());
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO mnada_app', current_schema());
  EXECUTE format('REVOKE INSERT, UPDATE ON %I.feature_flag, %I.corridor, %I.partner FROM mnada_app', current_schema(), current_schema(), current_schema());
  EXECUTE format('REVOKE SELECT ON %I.audit_event FROM mnada_app', current_schema());
  EXECUTE format('GRANT SELECT (seq, hash) ON %I.audit_event TO mnada_app', current_schema());
END $$;

-- Tenants may read their own payment's quote and transfers; row-level security keeps them out of other tenants.
ALTER TABLE quote ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON quote TO mnada_app USING (EXISTS (SELECT 1 FROM payment p WHERE p.id = quote.payment_id AND app_scope_ok(p.organisation_id)))
                                          WITH CHECK (EXISTS (SELECT 1 FROM payment p WHERE p.id = quote.payment_id AND app_scope_ok(p.organisation_id)));
ALTER TABLE rail_transfer ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON rail_transfer TO mnada_app USING (EXISTS (SELECT 1 FROM payment p WHERE p.id = rail_transfer.payment_id AND app_scope_ok(p.organisation_id)))
                                          WITH CHECK (EXISTS (SELECT 1 FROM payment p WHERE p.id = rail_transfer.payment_id AND app_scope_ok(p.organisation_id)));
