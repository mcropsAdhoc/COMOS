-- M12: field-encryption key rotation. Encrypted account details are immutable by design (a confirmed partner account, a beneficiary). Re-encrypting the SAME
-- plaintext under a newer key must still be possible, so each guard gets one narrow door: a transaction that has declared itself a re-key (app.rekey = 'on')
-- may change the ciphertext and key id and NOTHING else, and only to a different key id. Every other change is refused exactly as before.
-- The database cannot read the plaintext, so it cannot prove the new ciphertext holds the same data: the rotation job verifies that before it writes, and
-- records each batch in the audit log. Only the staff role can update these tables at all; tenants cannot.

CREATE OR REPLACE FUNCTION beneficiary_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rekeying boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'beneficiaries are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.screening_status <> 'pending' THEN RAISE EXCEPTION 'a beneficiary starts unscreened' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END IF;
  rekeying := COALESCE(current_setting('app.rekey', true), '') = 'on' AND NEW.key_id <> OLD.key_id;
  IF NEW.organisation_id <> OLD.organisation_id OR NEW.name <> OLD.name OR NEW.country <> OLD.country
     OR NEW.payout_method <> OLD.payout_method OR (NEW.account_details <> OLD.account_details AND NOT rekeying) THEN
    RAISE EXCEPTION 'beneficiary details are immutable; create a new beneficiary' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION partner_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rekeying boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'partner accounts are never deleted; enter a replacement' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  rekeying := COALESCE(current_setting('app.rekey', true), '') = 'on' AND NEW.key_id <> OLD.key_id;
  IF NEW.adapter_key <> OLD.adapter_key OR NEW.currency <> OLD.currency OR NEW.entered_by <> OLD.entered_by
     OR (NOT rekeying AND (NEW.account_details <> OLD.account_details OR NEW.key_id <> OLD.key_id)) THEN
    RAISE EXCEPTION 'partner account details are immutable; enter a replacement' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by THEN
    RAISE EXCEPTION 'already confirmed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
