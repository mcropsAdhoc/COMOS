-- M17 (system audit): four tables whose history could be rewritten by anyone holding the staff database role. Each gets the same kind of guard the
-- approvals, fees and partner accounts already have: what was recorded stays as recorded, and the few fields that legitimately change change once.

-- Raw partner webhooks are evidence of what a partner said. Only "when was it applied" and "how many times it arrived" may move.
CREATE FUNCTION webhook_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'webhook events are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.adapter_key <> OLD.adapter_key OR NEW.event_id <> OLD.event_id OR NEW.payload <> OLD.payload OR NEW.received_at <> OLD.received_at THEN
    RAISE EXCEPTION 'what a partner sent stays as received' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.processed_at IS NOT NULL AND NEW.processed_at IS DISTINCT FROM OLD.processed_at THEN RAISE EXCEPTION 'an applied event stays applied' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.deliveries < OLD.deliveries THEN RAISE EXCEPTION 'the delivery count only grows' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_event_guard BEFORE UPDATE OR DELETE ON webhook_event FOR EACH ROW EXECUTE FUNCTION webhook_event_guard();

-- The exception queue is the record of what the system refused to guess about. An exception is closed once, by a named person, with a written decision,
-- and a closed exception is final. Nothing about what was raised can be edited, and nothing is ever removed.
CREATE FUNCTION ops_exception_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'exceptions are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.id <> OLD.id OR NEW.kind <> OLD.kind OR NEW.payment_id IS DISTINCT FROM OLD.payment_id OR NEW.details <> OLD.details OR NEW.dedupe_key <> OLD.dedupe_key OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'what was raised cannot be edited' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.resolved_at IS NOT NULL THEN RAISE EXCEPTION 'a closed exception is final' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.resolved_at IS NOT NULL AND (COALESCE(NEW.resolved_by, '') = '' OR length(COALESCE(NEW.resolution, '')) < 5) THEN
    RAISE EXCEPTION 'closing an exception needs a named person and a written decision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_exception_guard BEFORE UPDATE OR DELETE ON ops_exception FOR EACH ROW EXECUTE FUNCTION ops_exception_guard();

-- Liquidity provider approvals are two-person control like regulator approvals. Terms, evidence and who entered it are fixed; it is confirmed once and
-- revoked once.
CREATE FUNCTION lp_approval_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'approvals are never deleted: revoke them' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.id <> OLD.id OR NEW.adapter_key <> OLD.adapter_key OR NEW.debtor_currency <> OLD.debtor_currency OR NEW.creditor_currency <> OLD.creditor_currency OR NEW.reference <> OLD.reference
     OR NEW.evidence_file <> OLD.evidence_file OR NEW.valid_from <> OLD.valid_from OR NEW.valid_to <> OLD.valid_to OR NEW.entered_by <> OLD.entered_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'an approval cannot be edited: enter a new one' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.confirmed_by IS NOT NULL AND (NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) THEN RAISE EXCEPTION 'already confirmed' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by) THEN RAISE EXCEPTION 'already revoked' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lp_approval_guard BEFORE UPDATE OR DELETE ON liquidity_provider_approval FOR EACH ROW EXECUTE FUNCTION lp_approval_guard();

-- A statement import is a fact about what was fetched and when. Only the count of genuinely new lines is filled in after the lines are stored.
CREATE FUNCTION statement_import_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'statement imports are never deleted' USING ERRCODE = 'integrity_constraint_violation'; END IF;
  IF NEW.id <> OLD.id OR NEW.adapter_key <> OLD.adapter_key OR NEW.period_from <> OLD.period_from OR NEW.period_to <> OLD.period_to OR NEW.line_count <> OLD.line_count OR NEW.imported_by <> OLD.imported_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'an import cannot be edited' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER statement_import_guard BEFORE UPDATE OR DELETE ON statement_import FOR EACH ROW EXECUTE FUNCTION statement_import_guard();
