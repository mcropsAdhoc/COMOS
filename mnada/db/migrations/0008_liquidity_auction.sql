-- M8: liquidity auction. Sealed bids from approved liquidity providers to execute a residual transfer; the lowest all-in cost wins.
-- Built AHEAD of the plan's condition ("start only after legal advice on whether running it needs a licence"), on the founder's instruction,
-- so the condition is enforced here instead: the feature flag cannot be switched on, and no auction can open, until a confirmed,
-- unexpired legal opinion scoped 'liquidity_auction' is on file. See docs/decisions/0010-m8-liquidity-auction.md.

-- A liquidity provider is a partner. It is NOT a corridor partner: policy never counts it as a licensed partner for a payment.
DO $$ DECLARE c text; BEGIN
  SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'partner'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%licensed_vasp%';
  IF c IS NOT NULL THEN EXECUTE format('ALTER TABLE partner DROP CONSTRAINT %I', c); END IF;
END $$;
ALTER TABLE partner ADD CONSTRAINT partner_type_check CHECK (type IN ('bank','mobile_money','licensed_vasp','psp','liquidity_provider'));

-- ---------------------------------------------------------------- the legal gate
CREATE FUNCTION auction_legal_cleared() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM readiness_evidence e
                  WHERE e.kind = 'legal_opinion' AND e.scope = 'liquidity_auction'
                    AND e.confirmed_by IS NOT NULL AND e.confirmed_by <> e.entered_by
                    AND (e.valid_until IS NULL OR e.valid_until >= current_date))
$$;
INSERT INTO feature_flag (name, enabled) VALUES ('liquidity_auction', false);
CREATE FUNCTION feature_flag_auction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name = 'liquidity_auction' AND NEW.enabled AND NOT auction_legal_cleared() THEN
    RAISE EXCEPTION 'the liquidity auction cannot be enabled: no confirmed, unexpired legal opinion scoped liquidity_auction is on file' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER feature_flag_auction_guard BEFORE INSERT OR UPDATE ON feature_flag FOR EACH ROW EXECUTE FUNCTION feature_flag_auction_guard();

-- ---------------------------------------------------------------- approved providers (two-person)
CREATE TABLE liquidity_provider_approval (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_key     text NOT NULL,
  debtor_currency char(3) NOT NULL REFERENCES currency(code),      -- what the debtor partner is debited in
  creditor_currency char(3) NOT NULL REFERENCES currency(code),    -- what the creditor partner receives
  reference       text NOT NULL,                                   -- agreement / due diligence reference
  evidence_file   text NOT NULL,
  valid_from      timestamptz NOT NULL,
  valid_to        timestamptz NOT NULL,
  entered_by      text NOT NULL,
  confirmed_by    text,
  confirmed_at    timestamptz,
  revoked_by      text,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to > valid_from),
  CHECK (debtor_currency <> creditor_currency),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE FUNCTION lp_approved(p_adapter text, p_debtor char, p_creditor char, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM liquidity_provider_approval a
                  WHERE a.adapter_key = p_adapter AND a.debtor_currency = p_debtor AND a.creditor_currency = p_creditor
                    AND a.confirmed_by IS NOT NULL AND a.confirmed_by <> a.entered_by AND a.revoked_at IS NULL
                    AND a.valid_from <= p_at AND p_at < a.valid_to)
     AND EXISTS (SELECT 1 FROM partner p WHERE p.adapter_key = p_adapter AND p.type = 'liquidity_provider' AND p_at::date <= p.licence_expiry)
$$;

-- ---------------------------------------------------------------- the auction
CREATE TABLE auction (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id          uuid NOT NULL UNIQUE REFERENCES netting_batch(id),     -- one auction per residual, ever
  transfer_id       uuid NOT NULL REFERENCES settlement_transfer(id),
  debtor_adapter    text NOT NULL,
  creditor_adapter  text NOT NULL,
  debtor_currency   char(3) NOT NULL REFERENCES currency(code),
  creditor_currency char(3) NOT NULL REFERENCES currency(code),
  amount            bigint NOT NULL CHECK (amount > 0),                    -- the creditor must receive exactly this, in its currency
  reserve_debit     bigint NOT NULL CHECK (reserve_debit > 0),             -- the most the debtor may be debited; a dearer bid is excluded
  opens_at          timestamptz NOT NULL DEFAULT now(),
  deadline          timestamptz NOT NULL,
  state             text NOT NULL DEFAULT 'open' CHECK (state IN ('open','awarded','no_award')),
  winner_bid_id     uuid,
  winner_adapter    text,
  winning_debit     bigint,
  opened_by         text NOT NULL,
  closed_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (deadline > opens_at),
  CHECK ((state = 'awarded') = (winner_bid_id IS NOT NULL AND winner_adapter IS NOT NULL AND winning_debit IS NOT NULL))
);
CREATE TABLE auction_bid (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id       uuid NOT NULL REFERENCES auction(id),
  provider_adapter text NOT NULL,
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  sealed           bytea,                      -- the bid, encrypted: nobody can read an amount before the deadline
  key_id           text,
  commitment       text,                       -- sha256 of the sealed bytes, so a bid cannot be swapped afterwards
  status           text NOT NULL CHECK (status IN ('sealed','declined','error','valid','excluded')),
  debit_amount     bigint CHECK (debit_amount > 0),
  valid_until      timestamptz,
  reason           text,
  UNIQUE (auction_id, provider_adapter)        -- one bid per provider
);

CREATE FUNCTION auction_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT COALESCE((SELECT enabled FROM feature_flag WHERE name = 'liquidity_auction'), false) THEN
    RAISE EXCEPTION 'the liquidity auction is not enabled' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT auction_legal_cleared() THEN
    RAISE EXCEPTION 'the liquidity auction needs a confirmed, unexpired legal opinion on file' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER auction_insert_guard BEFORE INSERT ON auction FOR EACH ROW EXECUTE FUNCTION auction_insert_guard();

CREATE FUNCTION auction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE best bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'auctions are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.batch_id <> OLD.batch_id OR NEW.transfer_id <> OLD.transfer_id OR NEW.amount <> OLD.amount OR NEW.reserve_debit <> OLD.reserve_debit
     OR NEW.deadline <> OLD.deadline OR NEW.debtor_currency <> OLD.debtor_currency OR NEW.creditor_currency <> OLD.creditor_currency
     OR NEW.debtor_adapter <> OLD.debtor_adapter OR NEW.creditor_adapter <> OLD.creditor_adapter THEN
    RAISE EXCEPTION 'the terms of an auction are immutable once it is open' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state <> 'open' AND NEW.state <> OLD.state THEN RAISE EXCEPTION 'a closed auction stays closed' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF OLD.state <> 'open' AND (NEW.winner_bid_id IS DISTINCT FROM OLD.winner_bid_id OR NEW.winning_debit IS DISTINCT FROM OLD.winning_debit) THEN
    RAISE EXCEPTION 'the result of an auction is final' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = 'open' AND NEW.state <> 'open' THEN
    IF now() < OLD.deadline THEN RAISE EXCEPTION 'an auction cannot be closed before its deadline' USING ERRCODE = 'integrity_constraint_violation'; END IF;
    IF EXISTS (SELECT 1 FROM auction_bid WHERE auction_id = OLD.id AND status = 'sealed') THEN
      RAISE EXCEPTION 'every bid must be opened before the auction closes' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    SELECT min(debit_amount) INTO best FROM auction_bid WHERE auction_id = OLD.id AND status = 'valid';
    IF NEW.state = 'awarded' THEN
      -- the lowest valid bid wins, and nothing dearer than the reserve can
      IF best IS NULL OR NEW.winning_debit <> best OR NEW.winning_debit > OLD.reserve_debit
         OR NOT EXISTS (SELECT 1 FROM auction_bid b WHERE b.id = NEW.winner_bid_id AND b.auction_id = OLD.id AND b.status = 'valid' AND b.debit_amount = NEW.winning_debit AND b.provider_adapter = NEW.winner_adapter) THEN
        RAISE EXCEPTION 'the winner must be the lowest valid bid within the reserve' USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    ELSIF best IS NOT NULL THEN
      RAISE EXCEPTION 'there is a valid bid: the auction must be awarded' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER auction_guard BEFORE UPDATE OR DELETE ON auction FOR EACH ROW EXECUTE FUNCTION auction_guard();

CREATE FUNCTION auction_bid_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a auction%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'bids are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  SELECT * INTO a FROM auction WHERE id = COALESCE(NEW.auction_id, OLD.auction_id);
  IF TG_OP = 'INSERT' THEN
    IF a.state <> 'open' OR now() >= a.deadline THEN RAISE EXCEPTION 'bidding is closed' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.debit_amount IS NOT NULL OR NEW.status IN ('valid','excluded') THEN RAISE EXCEPTION 'a bid is sealed when it is placed' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.auction_id <> OLD.auction_id OR NEW.provider_adapter <> OLD.provider_adapter OR NEW.submitted_at <> OLD.submitted_at
     OR NEW.sealed IS DISTINCT FROM OLD.sealed OR NEW.commitment IS DISTINCT FROM OLD.commitment THEN
    RAISE EXCEPTION 'a bid cannot be changed after it is placed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status <> 'sealed' AND NEW.status <> OLD.status THEN RAISE EXCEPTION 'a bid that has been opened stays as it was' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF OLD.debit_amount IS DISTINCT FROM NEW.debit_amount AND now() < a.deadline THEN RAISE EXCEPTION 'bids stay sealed until the deadline' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER auction_bid_guard BEFORE INSERT OR UPDATE OR DELETE ON auction_bid FOR EACH ROW EXECUTE FUNCTION auction_bid_guard();

-- ---------------------------------------------------------------- the transfer takes the winner
ALTER TABLE settlement_transfer ADD COLUMN auction_id uuid REFERENCES auction(id);
ALTER TABLE settlement_transfer ADD COLUMN provider_adapter text;
ALTER TABLE settlement_transfer ADD COLUMN agreed_debit bigint CHECK (agreed_debit > 0);

CREATE OR REPLACE FUNCTION settlement_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE falling_back boolean; awarding boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'settlement transfers are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  falling_back := OLD.rail = 'stablecoin' AND NEW.rail <> 'stablecoin' AND NEW.fallback_from = 'stablecoin' AND OLD.fallback_from IS NULL;
  -- The auction door: before anything has been sent, a transfer takes the provider an awarded auction chose, at the price it chose.
  awarding := OLD.auction_id IS NULL AND NEW.rail = 'auction' AND NEW.auction_id IS NOT NULL AND OLD.state = 'pending' AND OLD.external_ref IS NULL AND OLD.attempts = 0
    AND NEW.idempotency_key <> OLD.idempotency_key AND NEW.state = 'pending'
    AND EXISTS (SELECT 1 FROM auction a WHERE a.id = NEW.auction_id AND a.batch_id = OLD.batch_id AND a.state = 'awarded'
                   AND a.winner_adapter = NEW.provider_adapter AND a.winning_debit = NEW.agreed_debit);
  IF OLD.auction_id IS NOT NULL AND (NEW.auction_id IS DISTINCT FROM OLD.auction_id OR NEW.provider_adapter IS DISTINCT FROM OLD.provider_adapter OR NEW.agreed_debit IS DISTINCT FROM OLD.agreed_debit) THEN
    RAISE EXCEPTION 'an awarded provider and price are final' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.auction_id IS NULL AND (NEW.auction_id IS NOT NULL OR NEW.provider_adapter IS NOT NULL OR NEW.agreed_debit IS NOT NULL) AND NOT awarding THEN
    RAISE EXCEPTION 'a provider can be set only by an awarded auction, before anything is sent' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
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
  ELSIF NOT awarding THEN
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
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.liquidity_provider_approval, %I.auction, %I.auction_bid TO mnada_staff', s, s, s);
END $$;
