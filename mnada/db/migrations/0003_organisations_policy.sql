-- M2: organisations and KYB, users and roles, beneficiaries, screening, corridors, partners,
-- two-person approvals, feature flags, maker-checker, R5, stablecoin backstop, tenant isolation (RLS).

-- ---------------------------------------------------------------- organisations
CREATE TABLE organisation (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name          text NOT NULL,
  country             char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  registration_number text NOT NULL,
  kyb_status          text NOT NULL DEFAULT 'pending' CHECK (kyb_status IN ('pending','in_review','verified','rejected','suspended')),
  screening_status    text NOT NULL DEFAULT 'pending' CHECK (screening_status IN ('pending','clear','review','hit','unknown')),
  risk_tier           text NOT NULL DEFAULT 'medium' CHECK (risk_tier IN ('low','medium','high','prohibited')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (country, registration_number)
);

CREATE FUNCTION organisation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- A screening hit or review on a verified organisation suspends it automatically.
  IF NEW.kyb_status = 'verified' AND NEW.screening_status IN ('hit','review','unknown') THEN
    NEW.kyb_status := 'suspended';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER organisation_guard BEFORE INSERT OR UPDATE OR DELETE ON organisation FOR EACH ROW EXECUTE FUNCTION organisation_guard();

-- ---------------------------------------------------------------- users and roles
CREATE TABLE app_user (
  id            text PRIMARY KEY,                 -- OIDC subject; no names or contact data stored here
  mfa_enrolled  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE membership (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          text NOT NULL REFERENCES app_user(id),
  organisation_id  uuid REFERENCES organisation(id),
  role             text NOT NULL CHECK (role IN ('business_maker','business_approver','partner_operator','mnada_operations','compliance_officer','administrator')),
  payment_limit    bigint CHECK (payment_limit IS NULL OR payment_limit >= 0),
  limit_currency   char(3) REFERENCES currency(code),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((role IN ('business_maker','business_approver')) = (organisation_id IS NOT NULL)),
  CHECK ((payment_limit IS NULL) = (limit_currency IS NULL)),
  UNIQUE NULLS NOT DISTINCT (user_id, organisation_id, role)
);

-- ---------------------------------------------------------------- beneficiaries and screening
CREATE TABLE beneficiary (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id  uuid NOT NULL REFERENCES organisation(id),
  name             text NOT NULL,
  country          char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  payout_method    text NOT NULL CHECK (payout_method IN ('bank','mobile_money')),
  account_details  bytea NOT NULL,                -- ciphertext only (AES-256-GCM, see apps/api/src/crypto.ts)
  key_id           text NOT NULL,
  screening_status text NOT NULL DEFAULT 'pending' CHECK (screening_status IN ('pending','clear','review','hit','unknown')),
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX beneficiary_org_idx ON beneficiary (organisation_id);
CREATE FUNCTION beneficiary_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'beneficiaries are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.screening_status <> 'pending' THEN RAISE EXCEPTION 'a beneficiary starts unscreened' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.organisation_id <> OLD.organisation_id OR NEW.name <> OLD.name OR NEW.country <> OLD.country
     OR NEW.payout_method <> OLD.payout_method OR NEW.account_details <> OLD.account_details THEN
    RAISE EXCEPTION 'beneficiary details are immutable; create a new beneficiary' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER beneficiary_guard BEFORE INSERT OR UPDATE OR DELETE ON beneficiary FOR EACH ROW EXECUTE FUNCTION beneficiary_guard();

CREATE TABLE screening_result (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type  text NOT NULL CHECK (subject_type IN ('organisation','beneficiary')),
  subject_id    uuid NOT NULL,
  provider      text NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('clear','review','hit','unknown')),
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb,
  reviewed_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- A human decision names the human. AI risk scoring may only raise review flags; it can never clear (plan §9).
  CHECK (provider <> 'manual' OR reviewed_by IS NOT NULL),
  CHECK (provider <> 'ai_risk' OR outcome = 'review')
);
CREATE INDEX screening_subject_idx ON screening_result (subject_type, subject_id, created_at);
CREATE TRIGGER screening_result_append_only BEFORE UPDATE OR DELETE ON screening_result FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER screening_result_no_truncate BEFORE TRUNCATE ON screening_result FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();

-- The newest result is the subject's current status (a stale 'clear' can never outlive a later 'hit').
CREATE FUNCTION screening_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.subject_type = 'organisation' THEN
    UPDATE organisation SET screening_status = NEW.outcome WHERE id = NEW.subject_id;
  ELSE
    UPDATE beneficiary SET screening_status = NEW.outcome WHERE id = NEW.subject_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'screening subject % not found', NEW.subject_id USING ERRCODE = 'foreign_key_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER screening_apply AFTER INSERT ON screening_result FOR EACH ROW EXECUTE FUNCTION screening_apply();

-- ---------------------------------------------------------------- corridors, partners, flags, approvals
CREATE TABLE corridor (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_country            char(2) NOT NULL,
  destination_country       char(2) NOT NULL,
  source_currency           char(3) NOT NULL REFERENCES currency(code),
  destination_currency      char(3) NOT NULL REFERENCES currency(code),
  enabled                   boolean NOT NULL DEFAULT false,      -- default-deny (R3)
  min_amount                bigint NOT NULL DEFAULT 1 CHECK (min_amount > 0),
  max_amount                bigint NOT NULL CHECK (max_amount >= min_amount),   -- source currency, minor units
  approved_stablecoin_token text,
  UNIQUE (source_country, destination_country),
  CHECK (source_country <> destination_country)
);

CREATE TABLE partner (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  country        char(2) NOT NULL,
  type           text NOT NULL CHECK (type IN ('bank','mobile_money','licensed_vasp','psp')),
  licence_ref    text NOT NULL,
  licence_expiry date NOT NULL,
  adapter_key    text NOT NULL,
  rails          text[] NOT NULL DEFAULT '{}',
  UNIQUE (country, adapter_key)
);

CREATE TABLE feature_flag (
  name        text PRIMARY KEY,
  enabled     boolean NOT NULL DEFAULT false,
  changed_by  text,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO feature_flag (name, enabled) VALUES ('stablecoin', false);   -- R2: off at launch

CREATE TABLE approval (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country       char(2) NOT NULL,
  rail          text NOT NULL CHECK (rail IN ('stablecoin','papss','bank','local_netting')),
  reference     text NOT NULL,                   -- regulator reference
  evidence_file text NOT NULL,                   -- storage key of the evidence document
  valid_from    timestamptz NOT NULL,
  valid_to      timestamptz NOT NULL,
  entered_by    text NOT NULL,
  confirmed_by  text,
  confirmed_at  timestamptz,
  revoked_by    text,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to > valid_from),
  CHECK (confirmed_by IS NULL OR confirmed_by <> entered_by),            -- two-person control
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL))
);
CREATE FUNCTION approval_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'approvals are never deleted; revoke instead' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.country <> OLD.country OR NEW.rail <> OLD.rail OR NEW.reference <> OLD.reference OR NEW.evidence_file <> OLD.evidence_file
     OR NEW.valid_from <> OLD.valid_from OR NEW.valid_to <> OLD.valid_to OR NEW.entered_by <> OLD.entered_by THEN
    RAISE EXCEPTION 'approval content is immutable; revoke and enter a new one' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND (NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) THEN
    RAISE EXCEPTION 'approval is already confirmed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.revoked_by IS NOT NULL AND (NEW.revoked_by IS DISTINCT FROM OLD.revoked_by OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'approval is already revoked' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_guard BEFORE UPDATE OR DELETE ON approval FOR EACH ROW EXECUTE FUNCTION approval_guard();

-- A confirmed (two different people), unrevoked, in-date approval for a country and rail.
CREATE FUNCTION approval_current(p_country char, p_rail text, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM approval a
                  WHERE a.country = p_country AND a.rail = p_rail
                    AND a.confirmed_by IS NOT NULL AND a.confirmed_by <> a.entered_by
                    AND a.revoked_at IS NULL AND a.valid_from <= p_at AND p_at < a.valid_to)
$$;

-- R2 backstop (the TypeScript policy engine is the primary gate): flag on and both countries approved.
CREATE FUNCTION stablecoin_permitted(p_src char, p_dst char, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT enabled FROM feature_flag WHERE name = 'stablecoin'), false)
     AND approval_current(p_src, 'stablecoin', p_at) AND approval_current(p_dst, 'stablecoin', p_at)
$$;

-- ---------------------------------------------------------------- payments: tenant, maker-checker, R5, R2
ALTER TABLE payment ADD COLUMN organisation_id uuid REFERENCES organisation(id);
ALTER TABLE payment ADD COLUMN beneficiary_id uuid REFERENCES beneficiary(id);
ALTER TABLE payment ADD COLUMN maker_id text;
ALTER TABLE payment ADD COLUMN approver_id text;
ALTER TABLE payment ADD COLUMN source_country char(2);
ALTER TABLE payment ADD COLUMN destination_country char(2);
ALTER TABLE payment ADD COLUMN rail text NOT NULL DEFAULT 'local_netting' CHECK (rail IN ('local_netting','bank','papss','stablecoin'));
ALTER TABLE payment DROP CONSTRAINT payment_organisation_ref_idempotency_key_key;
ALTER TABLE payment DROP COLUMN organisation_ref;
ALTER TABLE payment ALTER COLUMN organisation_id SET NOT NULL;
ALTER TABLE payment ALTER COLUMN maker_id SET NOT NULL;
ALTER TABLE payment ALTER COLUMN source_country SET NOT NULL;
ALTER TABLE payment ALTER COLUMN destination_country SET NOT NULL;
ALTER TABLE payment ADD CONSTRAINT payment_org_key UNIQUE (organisation_id, idempotency_key);
ALTER TABLE payment ADD CONSTRAINT payment_countries_differ CHECK (source_country <> destination_country);

CREATE OR REPLACE FUNCTION payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org record; ben record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' THEN RAISE EXCEPTION 'a payment must start in DRAFT' USING ERRCODE = 'check_violation'; END IF;
    IF NEW.approver_id IS NOT NULL THEN RAISE EXCEPTION 'a payment starts without an approver' USING ERRCODE = 'check_violation'; END IF;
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
  IF NEW.approver_id IS DISTINCT FROM OLD.approver_id AND (OLD.approver_id IS NOT NULL OR NEW.state <> 'APPROVED') THEN
    RAISE EXCEPTION 'the approver is set once, together with approval' USING ERRCODE = 'integrity_constraint_violation';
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

  -- Maker-checker: the approver exists and is not the maker.
  IF NEW.state = 'APPROVED' AND (NEW.approver_id IS NULL OR NEW.approver_id = NEW.maker_id) THEN
    RAISE EXCEPTION 'maker-checker: approval needs a second person (approver %, maker %)', NEW.approver_id, NEW.maker_id USING ERRCODE = 'check_violation';
  END IF;

  -- R2 backstop: a stablecoin payment moves only while both countries hold a current, two-person approval.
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

-- ---------------------------------------------------------------- tenant isolation (plan §9)
-- The API connects, switches to mnada_app (SET LOCAL ROLE) and sets app.org_id (tenant) or app.scope = 'staff'.
-- Superusers and table owners (migrations, tests, the worker) are not subject to these policies.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mnada_app') THEN CREATE ROLE mnada_app NOLOGIN; END IF;
END $$;

ALTER TABLE payment      ENABLE ROW LEVEL SECURITY;
ALTER TABLE beneficiary  ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisation ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership   ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION app_scope_ok(row_org uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('app.scope', true) = 'staff' OR row_org::text = current_setting('app.org_id', true)
$$;
CREATE POLICY tenant ON payment      TO mnada_app USING (app_scope_ok(organisation_id)) WITH CHECK (app_scope_ok(organisation_id));
CREATE POLICY tenant ON beneficiary  TO mnada_app USING (app_scope_ok(organisation_id)) WITH CHECK (app_scope_ok(organisation_id));
CREATE POLICY tenant ON organisation TO mnada_app USING (app_scope_ok(id)) WITH CHECK (app_scope_ok(id));
CREATE POLICY tenant ON membership   TO mnada_app USING (organisation_id IS NULL AND current_setting('app.scope', true) = 'staff' OR app_scope_ok(organisation_id))
                                                  WITH CHECK (organisation_id IS NULL AND current_setting('app.scope', true) = 'staff' OR app_scope_ok(organisation_id));

DO $$ BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO mnada_app', current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA %I TO mnada_app', current_schema());
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO mnada_app', current_schema());
  -- Configuration (flags, corridors, partners) changes through migrations/seeds until M6 splits database roles.
  EXECUTE format('REVOKE INSERT, UPDATE ON %I.feature_flag, %I.corridor, %I.partner FROM mnada_app', current_schema(), current_schema(), current_schema());
  EXECUTE format('REVOKE SELECT ON %I.audit_event FROM mnada_app', current_schema());
  EXECUTE format('GRANT SELECT (seq, hash) ON %I.audit_event TO mnada_app', current_schema());
END $$;
