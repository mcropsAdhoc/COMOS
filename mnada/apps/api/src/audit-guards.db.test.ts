import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, TEST_DB_URL } from './test-db.js';

/** The system audit found four tables whose history the staff database role could rewrite. These tests are the proof that it no longer can. */
describe.skipIf(!TEST_DB_URL)('history cannot be rewritten (audit findings, migration 0012)', () => {
  let db: pg.Pool; let drop: () => Promise<void>;
  beforeAll(async () => { ({ pool: db, drop } = await createTestDb()); });
  afterAll(async () => { await drop(); });
  const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];

  it('raw webhooks: content and the applied time are fixed; the count only grows; nothing is deleted', async () => {
    await db.query("INSERT INTO webhook_event (adapter_key, event_id, payload) VALUES ('p','e1','{\"a\":1}')");
    await expect(db.query("UPDATE webhook_event SET payload='{\"a\":2}' WHERE event_id='e1'")).rejects.toThrow(/stays as received/);
    await expect(db.query("UPDATE webhook_event SET event_id='e2' WHERE event_id='e1'")).rejects.toThrow(/stays as received/);
    await db.query("UPDATE webhook_event SET deliveries = deliveries + 1 WHERE event_id='e1'");                       // allowed: a repeat delivery
    await expect(db.query("UPDATE webhook_event SET deliveries = 0 WHERE event_id='e1'")).rejects.toThrow(/only grows/);
    await db.query("UPDATE webhook_event SET processed_at = now() WHERE event_id='e1'");                              // allowed: applied
    await expect(db.query("UPDATE webhook_event SET processed_at = NULL WHERE event_id='e1'")).rejects.toThrow(/stays applied/);
    await expect(db.query("DELETE FROM webhook_event WHERE event_id='e1'")).rejects.toThrow(/never deleted/);
  });
  it('exceptions: what was raised is fixed; closing needs a named person and a decision; a closed one is final', async () => {
    const id = (await one("INSERT INTO ops_exception (kind, details, dedupe_key) VALUES ('position_break','{\"x\":1}','g-1') RETURNING id")).id;
    await expect(db.query("UPDATE ops_exception SET kind='other' WHERE id=$1", [id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query("UPDATE ops_exception SET details='{}' WHERE id=$1", [id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query("UPDATE ops_exception SET resolved_at=now() WHERE id=$1", [id])).rejects.toThrow(/named person and a written decision/);
    await expect(db.query("UPDATE ops_exception SET resolved_at=now(), resolved_by='u', resolution='ok' WHERE id=$1", [id])).rejects.toThrow(/named person/);   // too short
    await db.query("UPDATE ops_exception SET resolved_at=now(), resolved_by='ops-1', resolution='partner confirmed in writing' WHERE id=$1", [id]);
    await expect(db.query("UPDATE ops_exception SET resolution='quietly rewritten' WHERE id=$1", [id])).rejects.toThrow(/final/);
    await expect(db.query("UPDATE ops_exception SET resolved_at=NULL WHERE id=$1", [id])).rejects.toThrow(/final/);
    await expect(db.query("DELETE FROM ops_exception WHERE id=$1", [id])).rejects.toThrow(/never deleted/);
  });
  it('provider approvals: terms, evidence and the person who entered it are fixed; confirmed once, revoked once', async () => {
    await db.query("INSERT INTO partner (name, country, type, licence_ref, licence_expiry, adapter_key, rails) VALUES ('LP','ZA','liquidity_provider','L','2099-01-01','lp-g','{bank}')");
    const id = (await one("INSERT INTO liquidity_provider_approval (adapter_key, debtor_currency, creditor_currency, reference, evidence_file, valid_from, valid_to, entered_by) VALUES ('lp-g','UGX','KES','R','e', now()-interval '1 day', now()+interval '30 days','admin-1') RETURNING id")).id;
    await expect(db.query("UPDATE liquidity_provider_approval SET valid_to = now()+interval '9999 days' WHERE id=$1", [id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query("UPDATE liquidity_provider_approval SET entered_by='admin-2' WHERE id=$1", [id])).rejects.toThrow(/cannot be edited/);   // would let one person pose as two
    await db.query("UPDATE liquidity_provider_approval SET confirmed_by='admin-2', confirmed_at=now() WHERE id=$1", [id]);
    await expect(db.query("UPDATE liquidity_provider_approval SET confirmed_by='admin-3' WHERE id=$1", [id])).rejects.toThrow(/already confirmed/);
    await db.query("UPDATE liquidity_provider_approval SET revoked_by='admin-2', revoked_at=now() WHERE id=$1", [id]);
    await expect(db.query("UPDATE liquidity_provider_approval SET revoked_at=NULL WHERE id=$1", [id])).rejects.toThrow(/already revoked/);   // a revocation cannot be undone
    await expect(db.query("DELETE FROM liquidity_provider_approval WHERE id=$1", [id])).rejects.toThrow(/never deleted/);
  });
  it('statement imports: only the new-line count is filled in afterwards', async () => {
    const id = (await one("INSERT INTO statement_import (adapter_key, period_from, period_to, line_count, new_lines, imported_by) VALUES ('p', now()-interval '1 day', now(), 3, 0, 'w') RETURNING id")).id;
    await db.query("UPDATE statement_import SET new_lines = 3 WHERE id=$1", [id]);
    await expect(db.query("UPDATE statement_import SET line_count = 0 WHERE id=$1", [id])).rejects.toThrow(/cannot be edited/);
    await expect(db.query("DELETE FROM statement_import WHERE id=$1", [id])).rejects.toThrow(/never deleted/);
  });
});
