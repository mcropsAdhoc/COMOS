-- M1: double-entry ledger, pools and reservations, payment state machine, idempotency, outbox.
-- Invariants live in the database as the backstop; the TypeScript layer validates first for clear errors.

-- ---------------------------------------------------------------- ledger
CREATE TABLE ledger_account (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  currency    char(3) NOT NULL REFERENCES currency(code),
  kind        text NOT NULL CHECK (kind IN ('partner_position','payable','fee_income','fx_position','suspense')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency)
);

CREATE TABLE ledger_balance (
  account_id  uuid PRIMARY KEY REFERENCES ledger_account(id),
  balance     bigint NOT NULL DEFAULT 0,
  entry_count bigint NOT NULL DEFAULT 0
);

CREATE FUNCTION ledger_account_init() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ledger_balance (account_id) VALUES (NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_account_init AFTER INSERT ON ledger_account
  FOR EACH ROW EXECUTE FUNCTION ledger_account_init();
CREATE TRIGGER ledger_account_immutable BEFORE UPDATE OR DELETE ON ledger_account
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- payment is declared before journal so journal can reference it
CREATE TABLE payment (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_ref text NOT NULL,
  amount           bigint NOT NULL CHECK (amount > 0),
  currency         char(3) NOT NULL REFERENCES currency(code),
  state            text NOT NULL DEFAULT 'DRAFT',
  held_from        text,
  version          integer NOT NULL DEFAULT 1,
  idempotency_key  text NOT NULL,
  funded_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_ref, idempotency_key)
);

CREATE TABLE journal (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key     text NOT NULL UNIQUE,
  description         text NOT NULL,
  payment_id          uuid REFERENCES payment(id),
  reverses_journal_id uuid UNIQUE REFERENCES journal(id),
  created_by          text,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- amount is signed: positive = debit, negative = credit. Currency must equal the account's currency.
CREATE TABLE entry (
  id          bigserial PRIMARY KEY,
  journal_id  uuid NOT NULL REFERENCES journal(id),
  account_id  uuid NOT NULL,
  currency    char(3) NOT NULL,
  amount      bigint NOT NULL CHECK (amount <> 0),
  FOREIGN KEY (account_id, currency) REFERENCES ledger_account(id, currency)
);
CREATE INDEX entry_account_idx ON entry (account_id);
CREATE INDEX entry_journal_idx ON entry (journal_id);

-- R6: append-only. Corrections are new journals.
CREATE TRIGGER journal_append_only BEFORE UPDATE OR DELETE ON journal FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER journal_no_truncate BEFORE TRUNCATE ON journal FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER entry_append_only BEFORE UPDATE OR DELETE ON entry FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER entry_no_truncate BEFORE TRUNCATE ON entry FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();

-- Invariant 1: each journal balances to zero in every currency (checked at commit, so a journal
-- may be built entry by entry). A journal needs at least two entries.
CREATE FUNCTION check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j uuid; bad record; n integer;
BEGIN
  IF TG_TABLE_NAME = 'journal' THEN j := NEW.id; ELSE j := NEW.journal_id; END IF;
  SELECT count(*) INTO n FROM entry WHERE journal_id = j;
  IF n < 2 THEN
    RAISE EXCEPTION 'journal % needs at least two entries (has %)', j, n USING ERRCODE = 'check_violation';
  END IF;
  SELECT currency, sum(amount) AS s INTO bad FROM entry WHERE journal_id = j GROUP BY currency HAVING sum(amount) <> 0 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'journal % is unbalanced in % by %', j, bad.currency, bad.s USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();
CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- Stored balances are maintained by the database from entries (invariant 4 compares them to a rebuild).
CREATE FUNCTION entry_apply_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ledger_balance SET balance = balance + NEW.amount, entry_count = entry_count + 1
   WHERE account_id = NEW.account_id;
  RETURN NEW;
END $$;
CREATE TRIGGER entry_apply_balance AFTER INSERT ON entry FOR EACH ROW EXECUTE FUNCTION entry_apply_balance();

-- ---------------------------------------------------------------- pools and reservations
CREATE TABLE pool_account (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_ref       text NOT NULL,
  currency          char(3) NOT NULL,
  ledger_account_id uuid NOT NULL UNIQUE,
  minimum_level     bigint NOT NULL DEFAULT 0 CHECK (minimum_level >= 0),
  FOREIGN KEY (ledger_account_id, currency) REFERENCES ledger_account(id, currency),
  UNIQUE (partner_ref, currency)
);

CREATE TABLE reservation (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id     uuid NOT NULL REFERENCES pool_account(id),
  payment_id  uuid NOT NULL REFERENCES payment(id),
  amount      bigint NOT NULL CHECK (amount > 0),
  state       text NOT NULL DEFAULT 'active' CHECK (state IN ('active','released','consumed')),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_id, pool_id)
);

CREATE FUNCTION reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'reservations are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.pool_id <> OLD.pool_id OR NEW.payment_id <> OLD.payment_id OR NEW.amount <> OLD.amount OR NEW.expires_at <> OLD.expires_at THEN
      RAISE EXCEPTION 'reservation fields are immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.state <> 'active' AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'reservation is already %', OLD.state USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reservation_guard BEFORE UPDATE OR DELETE ON reservation FOR EACH ROW EXECUTE FUNCTION reservation_guard();

-- Invariant 3: available = confirmed balance - active reservations, never below zero.
-- Locking the pool row serialises concurrent checks; the next statement then sees committed data.
CREATE FUNCTION check_pool_available(p_pool uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE avail bigint;
BEGIN
  PERFORM 1 FROM pool_account WHERE id = p_pool FOR UPDATE;
  SELECT lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p_pool AND r.state = 'active'), 0)
    INTO avail
    FROM pool_account p JOIN ledger_balance lb ON lb.account_id = p.ledger_account_id
   WHERE p.id = p_pool;
  IF avail < 0 THEN
    RAISE EXCEPTION 'pool % would be overdrawn (available %)', p_pool, avail USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE FUNCTION reservation_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM check_pool_available(NEW.pool_id); RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER reservation_pool_check AFTER INSERT OR UPDATE ON reservation
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reservation_check();

CREATE FUNCTION balance_pool_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p uuid;
BEGIN
  SELECT id INTO p FROM pool_account WHERE ledger_account_id = NEW.account_id;
  IF p IS NOT NULL THEN PERFORM check_pool_available(p); END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balance_pool_check AFTER UPDATE ON ledger_balance
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION balance_pool_check();

-- ---------------------------------------------------------------- payment state machine
CREATE TABLE payment_transition_rule (
  from_state text NOT NULL,
  to_state   text NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
-- Must match packages/domain/src/payment-state.ts (a test enforces this).
INSERT INTO payment_transition_rule (from_state, to_state) VALUES
  ('DRAFT','SUBMITTED'),('SUBMITTED','SCREENING'),('SCREENING','QUOTED'),('QUOTED','APPROVED'),
  ('APPROVED','AWAITING_FUNDS'),('AWAITING_FUNDS','FUNDED'),('FUNDED','RESERVED'),
  ('RESERVED','PAYOUT_INSTRUCTED'),('PAYOUT_INSTRUCTED','PAID'),('PAID','RECONCILED'),
  ('SUBMITTED','REJECTED'),('SCREENING','REJECTED'),('QUOTED','REJECTED'),('APPROVED','REJECTED'),
  ('QUOTED','EXPIRED'),('APPROVED','EXPIRED'),('AWAITING_FUNDS','EXPIRED'),('EXPIRED','QUOTED'),
  ('SUBMITTED','ON_HOLD'),('SCREENING','ON_HOLD'),('QUOTED','ON_HOLD'),('APPROVED','ON_HOLD'),
  ('AWAITING_FUNDS','ON_HOLD'),('FUNDED','ON_HOLD'),('RESERVED','ON_HOLD'),
  ('ON_HOLD','SUBMITTED'),('ON_HOLD','SCREENING'),('ON_HOLD','QUOTED'),('ON_HOLD','APPROVED'),
  ('ON_HOLD','AWAITING_FUNDS'),('ON_HOLD','FUNDED'),('ON_HOLD','RESERVED'),
  ('ON_HOLD','REJECTED'),('ON_HOLD','REFUND_PENDING'),
  ('PAYOUT_INSTRUCTED','PAYOUT_UNKNOWN'),('PAYOUT_INSTRUCTED','PAYOUT_FAILED'),
  ('PAYOUT_UNKNOWN','PAID'),('PAYOUT_UNKNOWN','PAYOUT_FAILED'),
  ('PAYOUT_FAILED','REFUND_PENDING'),('REFUND_PENDING','REFUNDED');

CREATE FUNCTION payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' THEN
      RAISE EXCEPTION 'a payment must start in DRAFT' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.organisation_ref <> OLD.organisation_ref OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency
     OR NEW.idempotency_key <> OLD.idempotency_key THEN
    RAISE EXCEPTION 'payment organisation, amount, currency and key are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state = OLD.state THEN RETURN NEW; END IF;

  IF NOT EXISTS (SELECT 1 FROM payment_transition_rule WHERE from_state = OLD.state AND to_state = NEW.state) THEN
    RAISE EXCEPTION 'illegal payment transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state = 'ON_HOLD' THEN
    NEW.held_from := OLD.state;
  ELSIF OLD.state = 'ON_HOLD' THEN
    IF NEW.state = 'REJECTED' AND OLD.held_from IN ('FUNDED','RESERVED') THEN
      RAISE EXCEPTION 'funded payment cannot be rejected directly; it needs a refund' USING ERRCODE = 'check_violation';
    ELSIF NEW.state = 'REFUND_PENDING' AND OLD.held_from NOT IN ('FUNDED','RESERVED') THEN
      RAISE EXCEPTION 'payment held before funding has nothing to refund' USING ERRCODE = 'check_violation';
    ELSIF NEW.state NOT IN ('REJECTED','REFUND_PENDING') AND NEW.state IS DISTINCT FROM OLD.held_from THEN
      RAISE EXCEPTION 'a held payment may only return to %', OLD.held_from USING ERRCODE = 'check_violation';
    END IF;
    NEW.held_from := NULL;
  END IF;

  IF NEW.state = 'FUNDED' THEN NEW.funded_at := now(); END IF;
  IF NEW.state = 'REFUND_PENDING' AND NEW.funded_at IS NULL THEN
    RAISE EXCEPTION 'nothing to refund: payment was never funded' USING ERRCODE = 'check_violation';
  END IF;
  -- R4: no payout until funding is confirmed (FUNDED precedes RESERVED in the graph) and
  -- destination liquidity is reserved.
  IF NEW.state IN ('RESERVED','PAYOUT_INSTRUCTED') AND NOT EXISTS (
       SELECT 1 FROM reservation WHERE payment_id = NEW.id AND state = 'active') THEN
    RAISE EXCEPTION 'R4: no active liquidity reservation for payment %', NEW.id USING ERRCODE = 'check_violation';
  END IF;

  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER payment_guard BEFORE INSERT OR UPDATE OR DELETE ON payment FOR EACH ROW EXECUTE FUNCTION payment_guard();

-- ---------------------------------------------------------------- idempotency and outbox
CREATE TABLE idempotency_record (
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  dedupe_key   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  processed_at timestamptz,
  dead_at      timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (available_at) WHERE processed_at IS NULL AND dead_at IS NULL;
