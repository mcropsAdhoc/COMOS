-- M7: the stablecoin leg of a residual (rebalancing) transfer, and the fallback to a bank rail.
-- R2 stays enforced in the database at the moment that matters: when the intent to send over stablecoin is committed, before the provider is called.
-- A fallback to another rail is allowed ONLY if every earlier attempt is proven not to have paid. The database checks that too.

CREATE FUNCTION partner_country_of(p_adapter text) RETURNS char LANGUAGE sql STABLE AS $$
  SELECT country FROM partner WHERE adapter_key = p_adapter ORDER BY id LIMIT 1
$$;

-- One row per try at moving a residual. in_flight = intent committed, answer not yet known. A try ends in exactly one of:
--   succeeded  the provider paid                   failed     the provider says it did not and will not
--   cancelled  stopped before it could execute     (never sent: policy or the token price stopped it)
CREATE TABLE settlement_attempt (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id      uuid NOT NULL REFERENCES settlement_transfer(id),
  seq              integer NOT NULL,
  rail             text NOT NULL CHECK (rail IN ('bank','papss','stablecoin')),
  adapter_key      text NOT NULL,
  idempotency_key  text NOT NULL UNIQUE,
  external_ref     text,
  outcome          text NOT NULL DEFAULT 'in_flight' CHECK (outcome IN ('in_flight','succeeded','failed','cancelled')),
  reason           text,
  token            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  UNIQUE (transfer_id, seq),
  CHECK ((outcome = 'in_flight') = (resolved_at IS NULL))
);
-- At most one attempt per transfer may be live or paid at a time: this is what makes "paying twice" structurally impossible.
CREATE UNIQUE INDEX settlement_attempt_one_live ON settlement_attempt (transfer_id) WHERE outcome IN ('in_flight','succeeded');

CREATE FUNCTION settlement_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t settlement_transfer%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settlement attempts are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO t FROM settlement_transfer WHERE id = NEW.transfer_id;
    -- R2 backstop: a stablecoin try needs the flag and a current two-person approval for both countries, checked now, before any call.
    IF NEW.rail = 'stablecoin' AND NEW.outcome = 'in_flight'
       AND NOT stablecoin_permitted(partner_country_of(t.debtor_adapter), partner_country_of(t.creditor_adapter), now()) THEN
      RAISE EXCEPTION 'R2: stablecoin is not approved for % -> %', partner_country_of(t.debtor_adapter), partner_country_of(t.creditor_adapter) USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.transfer_id <> OLD.transfer_id OR NEW.seq <> OLD.seq OR NEW.rail <> OLD.rail OR NEW.adapter_key <> OLD.adapter_key OR NEW.idempotency_key <> OLD.idempotency_key THEN
    RAISE EXCEPTION 'an attempt''s identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.external_ref IS NOT NULL AND NEW.external_ref IS DISTINCT FROM OLD.external_ref THEN RAISE EXCEPTION 'external reference is set once' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF OLD.outcome <> 'in_flight' AND NEW.outcome <> OLD.outcome THEN RAISE EXCEPTION 'an attempt that ended as % stays that way', OLD.outcome USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER settlement_attempt_guard BEFORE INSERT OR UPDATE OR DELETE ON settlement_attempt FOR EACH ROW EXECUTE FUNCTION settlement_attempt_guard();

ALTER TABLE settlement_transfer ADD COLUMN fallback_from text CHECK (fallback_from IN ('stablecoin'));
ALTER TABLE settlement_transfer ADD COLUMN submitted_at timestamptz;

-- Replace the transfer guard: identical rules, plus ONE narrow door. A transfer that tried stablecoin may change rail, key and state
-- (and clear its external reference) exactly once, and only when no attempt is live or paid.
CREATE OR REPLACE FUNCTION settlement_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE falling_back boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settlement transfers are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  falling_back := OLD.rail = 'stablecoin' AND NEW.rail <> 'stablecoin' AND NEW.fallback_from = 'stablecoin' AND OLD.fallback_from IS NULL;
  IF falling_back THEN
    IF EXISTS (SELECT 1 FROM settlement_attempt WHERE transfer_id = OLD.id AND outcome IN ('in_flight','succeeded')) THEN
      RAISE EXCEPTION 'cannot fall back: a stablecoin attempt is still in flight or has paid' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM settlement_attempt WHERE transfer_id = OLD.id AND rail = 'stablecoin') THEN
      RAISE EXCEPTION 'cannot fall back: no stablecoin attempt is on record' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.idempotency_key = OLD.idempotency_key THEN
      RAISE EXCEPTION 'a fallback must use a new idempotency key: the provider would answer with the old transfer' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.state NOT IN ('pending','failed') OR NEW.external_ref IS NOT NULL THEN
      RAISE EXCEPTION 'a fallback restarts the transfer as pending, with no external reference' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    IF NEW.rail <> OLD.rail OR NEW.idempotency_key <> OLD.idempotency_key THEN
      RAISE EXCEPTION 'settlement transfer identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.external_ref IS NOT NULL AND NEW.external_ref IS DISTINCT FROM OLD.external_ref THEN
      RAISE EXCEPTION 'external reference is set once' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.state IN ('succeeded','failed') AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'transfer is already %', OLD.state USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF NEW.batch_id <> OLD.batch_id OR NEW.amount <> OLD.amount OR NEW.debtor_adapter <> OLD.debtor_adapter OR NEW.creditor_adapter <> OLD.creditor_adapter THEN
    RAISE EXCEPTION 'settlement transfer identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DO $$ DECLARE s text := current_schema(); BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.settlement_attempt TO mnada_staff', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.partner_country_of(text) TO mnada_staff', s);
END $$;
