import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { buildApp } from './app.js';
import type { Db } from './db.js';
import { evaluateAlerts, syncAlerts } from './alerts.js';
import { runIntegrity, recordIntegrity } from './integrity.js';
import { MemoryNotifier, type Notification, type Notifier } from './notifier.js';
import { reconcileStatements } from './statements.js';
import { getPayment, createPayment, transitionPaymentAs } from './payments.js';
import { advanceUntilStable } from './settlement.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { SEEDS_DIR } from './seed.js';

const MIGRATIONS = new URL('../../../db/migrations', import.meta.url).pathname;
const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };
const min = (n: number) => n * 60_000;

describe.skipIf(!TEST_DB_URL)('operating the system: integrity, alerts, metrics, readiness', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let app: FastifyInstance; let priv: CryptoKey; const notifier = new MemoryNotifier();
  beforeAll(async () => {
    h = await createFlowHarness();
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    app = buildApp({ config, db: h.db, keys: kp.publicKey, fieldKeys: h.w.keys, settlement: h.d, metricsToken: 'scrape-secret-token', notifier });
  });
  afterAll(async () => { await app.close(); h.restoreRates(); await h.drop(); });
  const tok = (sub: string, roles: string[], org?: string) => new SignJWT({ roles, ...(org ? { org } : {}), amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, t: string, body?: unknown, key?: string) => app.inject({ method, url, headers: { authorization: `Bearer ${t}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  const alertKeys = async (now = new Date()) => (await evaluateAlerts(h.db, now)).map((a) => a.key);
  /** Damages the database behind the system's back, as a fault or an intruder would, inside a transaction that is always rolled back. */
  const tamper = async (table: string, sql: string, check: (db: Db) => Promise<void>) => {
    const c = await h.db.connect();
    try { await c.query('BEGIN'); await c.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`); await c.query(sql); await check(c as unknown as Db); }
    finally { await c.query('ROLLBACK'); c.release(); }
  };

  describe('integrity checks', () => {
    it('a healthy system passes every check, including that the schema matches the migration files', async () => {
      await h.pay('ugke', 10_000_000n); await h.pay('keug', 45_000_000n); await h.net(); await h.settleAll();
      const r = await runIntegrity(h.db, { migrationsDir: MIGRATIONS });
      expect(r.checks.filter((c) => !c.ok)).toEqual([]);
      expect(r.ok).toBe(true); expect(r.checks.length).toBeGreaterThanOrEqual(11);
      void SEEDS_DIR;
    });
    it('catches a tampered audit event', async () => {
      await tamper('audit_event', "UPDATE audit_event SET payload = jsonb_set(payload, '{x}', '\"edited\"') WHERE seq = (SELECT min(seq) FROM audit_event)", async (db) => {
        const r = await runIntegrity(db); expect(r.checks.find((c) => c.name === 'audit_chain')!.ok).toBe(false); expect(r.ok).toBe(false);
      });
      expect((await runIntegrity(h.db)).ok).toBe(true);
    });
    it('catches a balance changed without an entry, and an entry changed without its balance', async () => {
      await tamper('ledger_balance', "UPDATE ledger_balance SET balance = balance + 1 WHERE account_id = (SELECT id FROM ledger_account WHERE code = 'customer_funds:UGX')", async (db) => {
        expect((await runIntegrity(db)).checks.find((c) => c.name === 'stored_balances_match_entries')!.ok).toBe(false);
      });
      expect((await runIntegrity(h.db)).ok).toBe(true);
    });
    it('catches a payment that claims to be paid with no money trail', async () => {
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(1_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
      await tamper('payment', `UPDATE payment SET state = 'PAID' WHERE id = '${p.id}'`, async (db) => {
        const c = (await runIntegrity(db)).checks.find((x) => x.name === 'paid_payments_have_one_receipt_and_one_payout')!;
        expect(c.ok).toBe(false); expect(c.offenders).toContain(p.id);
      });
      expect((await runIntegrity(h.db)).ok).toBe(true);
    });
    it('catches a schema that no longer matches the release it claims to be', async () => {
      await h.db.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '0003_organisations_policy.sql'");
      const r = await runIntegrity(h.db, { migrationsDir: MIGRATIONS });
      expect(r.checks.find((c) => c.name === 'schema_matches_migration_files')).toMatchObject({ ok: false, offenders: ['0003_organisations_policy.sql'] });
      const real = (await import('node:crypto')).createHash('sha256').update(await (await import('node:fs/promises')).readFile(`${MIGRATIONS}/0003_organisations_policy.sql`, 'utf8')).digest('hex');
      await h.db.query("UPDATE schema_migrations SET checksum = $1 WHERE name = '0003_organisations_policy.sql'", [real]);
      expect((await runIntegrity(h.db, { migrationsDir: MIGRATIONS })).ok).toBe(true);
    });
  });

  describe('alerts', () => {
    it('start from a quiet system with only "integrity has not run" and "reconciliation is overdue" outstanding', async () => {
      expect((await alertKeys()).sort()).toEqual(['integrity_check_overdue', 'reconciliation_overdue']);
    });
    it('clear once the things they ask for are done', async () => {
      await recordIntegrity(h.db, await runIntegrity(h.db));
      await reconcileStatements(h.d, 'sim-bank-ug', new Date(0), new Date(Date.now() + 3_600_000)); await reconcileStatements(h.d, 'sim-bank-ke', new Date(0), new Date(Date.now() + 3_600_000));
      expect(await alertKeys()).toEqual([]);
    });
    it('the worker falling behind: a backlog, then dead letters', async () => {
      await h.db.query("INSERT INTO outbox (topic, payload, dedupe_key, available_at) VALUES ('x','{}','old-1', now() - interval '3 minutes')");
      const a = (await evaluateAlerts(h.db)).find((x) => x.key === 'outbox_backlog')!;
      expect(a).toMatchObject({ severity: 'warning', runbook: 'docs/runbooks/outbox.md' });
      expect((await evaluateAlerts(h.db, new Date(Date.now() + min(20)))).find((x) => x.key === 'outbox_backlog')!.severity).toBe('critical');
      await h.db.query("UPDATE outbox SET dead_at = now() WHERE dedupe_key = 'old-1'");
      expect(await alertKeys()).toContain('outbox_dead_letters');
      await h.db.query("UPDATE outbox SET processed_at = now() WHERE dedupe_key = 'old-1'"); expect(await alertKeys()).toEqual([]);
    });
    it('a payment the system should be moving but is not; one that is waiting on a person is never reported', async () => {
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(2_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
      await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
      const later = (m: number) => new Date(Date.now() + min(m));
      expect(await alertKeys(later(5))).not.toContain('payments_stuck');
      expect((await evaluateAlerts(h.db, later(15))).find((a) => a.key === 'payments_stuck')!.severity).toBe('warning');
      expect((await evaluateAlerts(h.db, later(45))).find((a) => a.key === 'payments_stuck')!.severity).toBe('critical');
      await advanceUntilStable(h.d, p.id);                                                                  // it reaches QUOTED: waiting for a human, not stuck
      expect((await getPayment(h.db, p.id)).state).toBe('QUOTED');
      expect(await alertKeys(later(300))).not.toContain('payments_stuck');
    });
    it('an unknown payout is an alert from five minutes, critical from thirty, and clears when it is resolved', async () => {
      h.ke.next('timeout_before');
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
      await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
      await advanceUntilStable(h.d, p.id);
      const { approvePayment } = await import('./payments.js'); await approvePayment(h.db, h.w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` });
      await advanceUntilStable(h.d, p.id); h.ug.buyerPays(h.ug.refFor(`collection:${p.id}`)!, money(10_000_000n, 'UGX')); await h.deliver(h.ug);
      await advanceUntilStable(h.d, p.id);
      expect((await getPayment(h.db, p.id)).state).toBe('PAYOUT_UNKNOWN');
      const at = (m: number) => new Date(Date.now() + min(m));
      expect(await alertKeys(at(1))).not.toContain('payout_unknown');
      expect((await evaluateAlerts(h.db, at(6))).find((a) => a.key === 'payout_unknown')).toMatchObject({ severity: 'warning', runbook: 'docs/runbooks/unknown-payout.md' });
      expect((await evaluateAlerts(h.db, at(40))).find((a) => a.key === 'payout_unknown')!.severity).toBe('critical');
      const { opsDeclareUnknownPayoutFailed } = await import('./settlement.js'); const { ops } = await import('./test-fixtures.js');
      await opsDeclareUnknownPayoutFailed(h.d, ops, p.id, 'partner confirmed in writing that nothing was paid'); await advanceUntilStable(h.d, p.id); h.ug.settleAll(); await advanceUntilStable(h.d, p.id);
      expect(await alertKeys(at(40))).not.toContain('payout_unknown');
    });
    it('money-or-records exceptions are critical the moment they exist', async () => {
      h.ug.injectStatementLine({ externalRef: 'ghost-alert-1', direction: 'out', amount: money(1n, 'UGX'), occurredAt: new Date(), description: 'x' });
      await reconcileStatements(h.d, 'sim-bank-ug', new Date(0), new Date(Date.now() + 3_600_000));
      const a = (await evaluateAlerts(h.db)).find((x) => x.key === 'exceptions_money_or_records')!;
      expect(a.severity).toBe('critical'); expect(Object.keys((a.detail as { kinds: object }).kinds)).toEqual(expect.arrayContaining(['unknown_statement_line', 'position_break']));
      await h.db.query("UPDATE ops_exception SET resolved_at = now(), resolved_by = 'ops-test', resolution = 'closed by the test, with a reason' WHERE resolved_at IS NULL");
      expect(await alertKeys()).not.toContain('exceptions_money_or_records');
    });
    it('a partner licence nearing its end, a pool below its minimum, a failed integrity check', async () => {
      await h.db.query("UPDATE partner SET licence_expiry = current_date + 20 WHERE adapter_key = 'sim-bank-ke'");
      expect((await evaluateAlerts(h.db)).find((a) => a.key === 'partner_licence_expiring')).toMatchObject({ severity: 'warning', detail: { partners: [{ partner: 'sim-bank-ke', daysLeft: 20 }] } });
      await h.db.query("UPDATE partner SET licence_expiry = current_date + 3 WHERE adapter_key = 'sim-bank-ke'");
      expect((await evaluateAlerts(h.db)).find((a) => a.key === 'partner_licence_expiring')!.severity).toBe('critical');
      await h.db.query("UPDATE partner SET licence_expiry = '2099-12-31' WHERE adapter_key = 'sim-bank-ke'");
      await h.db.query("UPDATE pool_account SET minimum_level = 10000000000000 WHERE partner_ref = 'sim-bank-ke' AND currency = 'KES'");
      expect(await alertKeys()).toContain('pool_below_minimum');
      await h.db.query("UPDATE pool_account SET minimum_level = 0 WHERE partner_ref = 'sim-bank-ke'");
      await h.db.query("INSERT INTO integrity_run (ok, checks, duration_ms) VALUES (false, '[]', 1)");
      expect((await evaluateAlerts(h.db)).find((a) => a.key === 'integrity_check_failed')!.severity).toBe('critical');
      await recordIntegrity(h.db, await runIntegrity(h.db)); expect(await alertKeys()).not.toContain('integrity_check_failed');
    });
    it('a webhook that arrived and was never applied', async () => {
      await h.db.query("INSERT INTO webhook_event (adapter_key, event_id, payload, received_at) VALUES ('sim-bank-ke','stale-1','{}', now() - interval '20 minutes')");
      expect(await alertKeys()).toContain('webhooks_unprocessed');
      await h.db.query("UPDATE webhook_event SET processed_at = now() WHERE event_id = 'stale-1'");
    });

    describe('notification', () => {
      it('tells a person once when an alert opens and once when it clears, with nothing personal in the message', async () => {
        const n = new MemoryNotifier();
        await h.db.query("INSERT INTO outbox (topic, payload, dedupe_key, available_at) VALUES ('x','{}','notify-1', now() - interval '30 minutes')");
        const first = await syncAlerts(h.db, n); const second = await syncAlerts(h.db, n);
        expect(first.opened).toContain('outbox_backlog'); expect(second.opened).toEqual([]); expect(second.stillOpen).toContain('outbox_backlog');
        expect(n.sent.filter((x) => x.key === 'outbox_backlog' && x.kind === 'alert')).toHaveLength(1);
        await h.db.query("UPDATE outbox SET processed_at = now() WHERE dedupe_key = 'notify-1'");
        const third = await syncAlerts(h.db, n); await syncAlerts(h.db, n);
        expect(third.resolved).toContain('outbox_backlog');
        expect(n.sent.filter((x) => x.key === 'outbox_backlog' && x.kind === 'resolved')).toHaveLength(1);
        const text = JSON.stringify(n.sent);
        for (const secret of ['Acme', 'Nairobi', '0011223344', 'SETTLE-', h.w.maker.userId]) expect(text).not.toContain(secret);
        expect(n.sent.every((x) => x.runbook.startsWith('docs/runbooks/'))).toBe(true);
      });
      it('a notification that fails to send is retried on the next pass, never dropped', async () => {
        let up = false; const sent: Notification[] = [];
        const flaky: Notifier = { async send(x) { if (!up) throw new Error('pager down'); sent.push(x); } };
        await h.db.query("UPDATE alert_event SET resolved_at = now(), notified_at = now(), resolved_notified_at = now() WHERE resolved_at IS NULL");
        await h.db.query("INSERT INTO outbox (topic, payload, dedupe_key, available_at) VALUES ('x','{}','notify-2', now() - interval '30 minutes')");
        await syncAlerts(h.db, flaky); expect(sent).toHaveLength(0);
        up = true; await syncAlerts(h.db, flaky);
        expect(sent.map((s) => s.key)).toContain('outbox_backlog');
        await h.db.query("UPDATE outbox SET processed_at = now() WHERE dedupe_key = 'notify-2'"); await syncAlerts(h.db, flaky);
      });
    });
  });

  describe('metrics and probes', () => {
    it('/metrics needs the scraper token, does not exist without one, and never exposes ids or names in labels', async () => {
      expect((await app.inject('/metrics')).statusCode).toBe(401);
      expect((await app.inject({ url: '/metrics', headers: { authorization: 'Bearer wrong-token-value' } })).statusCode).toBe(401);
      expect((await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${await tok('u', ['administrator'])}` } })).statusCode).toBe(401);   // a user token is not a scraper token
      const bare = buildApp({ config, db: h.db, keys: (await generateKeyPair('RS256')).publicKey, fieldKeys: h.w.keys });
      expect((await bare.inject({ url: '/metrics', headers: { authorization: 'Bearer anything' } })).statusCode).toBe(404);
      const r = await app.inject({ url: '/metrics', headers: { authorization: 'Bearer scrape-secret-token' } });
      expect(r.statusCode).toBe(200); expect(r.headers['content-type']).toContain('text/plain');
      for (const name of ['mnada_payments{state="RECONCILED"}', 'mnada_outbox_pending', 'mnada_exceptions_open', 'mnada_pool_available{partner="sim-bank-ke",currency="KES"}', 'mnada_integrity_last_ok 1', 'mnada_partner_licence_days_left', 'mnada_http_requests_total', 'mnada_http_request_seconds_bucket']) expect(r.body, name).toContain(name);
      expect(r.body).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);     // no payment, organisation or user id in any label
      expect(r.body).not.toMatch(/Acme|Nairobi|maker-/);
    });
    it('/livez never touches the database, /readyz does, and the probes need no sign-in', async () => {
      expect((await app.inject('/livez')).json()).toEqual({ status: 'alive' });
      expect((await app.inject('/readyz')).statusCode).toBe(200);
    });
  });

  describe('go-live readiness', () => {
    const hash = 'a'.repeat(64);
    const admin1 = () => tok('admin-a', ['administrator']); const admin2 = () => tok('admin-b', ['administrator']);
    const report = async () => (await call('GET', '/v1/ops/readiness', await tok('ops-1', ['mnada_operations']))).json() as { readyForLiveMoney: boolean; reasonNotReady: string[]; items: Array<{ id: string; status: string; detail: string }> };
    const status = (r: Awaited<ReturnType<typeof report>>, id: string) => r.items.find((i) => i.id === id)!.status;
    const record = async (body: Record<string, unknown>, who: [() => Promise<string>, () => Promise<string>] = [admin1, admin2]) => {
      const e = await call('POST', '/v1/admin/evidence', await who[0](), { sha256: hash, signer: 'someone', ...body }, `ev-${Math.random()}`);
      expect(e.statusCode).toBe(201);
      expect((await call('POST', `/v1/admin/evidence/${e.json().id}/confirm`, await who[1](), undefined, `evc-${Math.random()}`)).statusCode).toBe(200);
    };

    it('starts with everything that needs a person marked missing, and says why it is not ready', async () => {
      const r = await report();
      expect(r.readyForLiveMoney).toBe(false);
      for (const id of ['legal_opinion', 'real_partners', 'adapter_conformance', 'signoff_legal', 'signoff_compliance', 'signoff_technical', 'pentest', 'restore_drill', 'unknown_payout_rehearsal', 'load_test']) expect(status(r, id), id).toBe('missing');
      const quiet = buildApp({ config, db: h.db, keys: (await generateKeyPair('RS256')).publicKey, fieldKeys: h.w.keys });
      const noPager = (await quiet.inject({ url: '/v1/ops/readiness', headers: { authorization: `Bearer ${await tok('ops-1', ['mnada_operations'])}` } })).statusCode;
      expect(noPager).toBe(401);                                              // (a different key, so this app rejects the token: readiness needs a signed-in person)
      expect(r.reasonNotReady).toContain('Written legal opinion on licensing and permitted activity, for every country in scope');
      expect(status(r, 'integrity')).toBe('met'); expect(status(r, 'live_mode')).toBe('blocked_by_design');
      expect(r.items.find((i) => i.id === 'real_partners')!.detail).toContain('only simulated partners');
    });
    it('evidence needs two different administrators, is immutable, and only administrators can record it', async () => {
      const e = await call('POST', '/v1/admin/evidence', await admin1(), { kind: 'legal_opinion', reference: 'vault://legal/opinion-2026-12.pdf', sha256: hash, signer: 'Counsel LLP' }, 'e1');
      expect(e.statusCode).toBe(201);
      expect((await call('POST', `/v1/admin/evidence/${e.json().id}/confirm`, await admin1(), undefined, 'e2')).statusCode).toBe(422);        // the same person cannot confirm their own entry
      expect(status(await report(), 'legal_opinion')).toBe('missing');                                                                           // unconfirmed counts for nothing
      expect((await call('POST', `/v1/admin/evidence/${e.json().id}/confirm`, await admin2(), undefined, 'e3')).statusCode).toBe(200);
      expect(status(await report(), 'legal_opinion')).toBe('met');
      await expect(h.db.query("UPDATE readiness_evidence SET reference = 'elsewhere' WHERE id = $1", [e.json().id])).rejects.toThrow(/immutable/);
      await expect(h.db.query('DELETE FROM readiness_evidence WHERE id = $1', [e.json().id])).rejects.toThrow(/never deleted/);
      expect((await call('POST', '/v1/admin/evidence', await tok('ops-1', ['mnada_operations']), { kind: 'legal_opinion', reference: 'vault://x/y.pdf', sha256: hash, signer: 's' }, 'e4')).statusCode).toBe(403);
      expect((await call('POST', '/v1/admin/evidence', await admin1(), { kind: 'legal_opinion', reference: 'vault://x/y.pdf', sha256: 'not-a-hash', signer: 's' }, 'e5')).statusCode).toBe(400);
      expect((await call('POST', '/v1/admin/evidence', await admin1(), { kind: 'partner_agreement', reference: 'vault://x/y.pdf', sha256: hash, signer: 's' }, 'e6')).statusCode).toBe(422);   // an agreement says which partner
    });
    it('expired evidence stops counting', async () => {
      await record({ kind: 'pentest_report', reference: 'vault://security/pentest.pdf', signer: 'Independent Testers Ltd', validUntil: '2020-01-01' });
      expect(status(await report(), 'pentest')).toBe('expired');
      await record({ kind: 'pentest_report', reference: 'vault://security/pentest-2.pdf', signer: 'Independent Testers Ltd', validUntil: '2099-01-01' });
      expect(status(await report(), 'pentest')).toBe('met');
    });
    it('the three sign-offs must be three different people', async () => {
      await record({ kind: 'signoff_legal', reference: 'vault://signoff/legal.pdf', signer: 'A. Counsel' });
      await record({ kind: 'signoff_compliance', reference: 'vault://signoff/compliance.pdf', signer: 'A. Counsel' });
      await record({ kind: 'signoff_technical', reference: 'vault://signoff/technical.pdf', signer: 'A. Counsel' });
      let r = await report();
      expect([status(r, 'signoff_legal'), status(r, 'signoff_compliance'), status(r, 'signoff_technical')]).toEqual(['met', 'met', 'met']);
      expect(status(r, 'signoff_distinct')).toBe('missing');
      await record({ kind: 'signoff_compliance', reference: 'vault://signoff/compliance-2.pdf', signer: 'B. Compliance' });
      await record({ kind: 'signoff_technical', reference: 'vault://signoff/technical-2.pdf', signer: 'C. Engineer' });
      r = await report(); expect(status(r, 'signoff_distinct')).toBe('met');
    });
    it('automated evidence counts only when it passed, recently', async () => {
      await h.db.query("INSERT INTO drill_run (kind, at, ok) VALUES ('restore_drill', now() - interval '45 days', true), ('restore_drill', now() - interval '1 day', false), ('load_test', now(), true)");
      let r = await report(); expect(status(r, 'restore_drill')).toBe('missing'); expect(status(r, 'load_test')).toBe('met');
      await h.db.query("INSERT INTO drill_run (kind, ok) VALUES ('restore_drill', true)");
      r = await report(); expect(status(r, 'restore_drill')).toBe('met');
      await expect(h.db.query("UPDATE drill_run SET ok = true")).rejects.toThrow(/append-only/);
    });
    it('even with every piece of evidence in, THIS build says it is not ready for live money: live mode does not exist (R8)', async () => {
      await record({ kind: 'data_location_decision', reference: 'vault://decisions/data-location.pdf', signer: 'DPO' });
      await record({ kind: 'screening_provider_decision', reference: 'vault://decisions/providers.pdf', signer: 'Head of compliance' });
      await record({ kind: 'incident_contacts', reference: 'vault://ops/contacts.pdf', signer: 'COO' });
      await h.db.query("INSERT INTO drill_run (kind, ok) VALUES ('unknown_payout_rehearsal', true)");
      const r = await report();
      expect(r.readyForLiveMoney).toBe(false);
      expect(r.items.find((i) => i.id === 'live_mode')).toMatchObject({ status: 'blocked_by_design', blocking: true });
      expect(status(r, 'real_partners')).toBe('missing');            // no real partner exists: the one thing evidence alone cannot supply
    });
  });
});
