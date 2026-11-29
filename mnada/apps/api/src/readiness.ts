import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { appendAudit } from './audit.js';
import { type Db, withTransaction } from './db.js';

export type EvidenceKind = 'legal_opinion' | 'partner_agreement' | 'signoff_legal' | 'signoff_compliance' | 'signoff_technical' | 'pentest_report' | 'data_location_decision' | 'screening_provider_decision' | 'incident_contacts';

/** The system records WHERE a signed document is and its hash. It never holds the document, and it cannot tell whether the document is any good: people do that. */
export async function enterEvidence(db: Db, p: Principal, e: { kind: EvidenceKind; scope?: string | undefined; reference: string; sha256: string; summary?: string | undefined; signer: string; validUntil?: string | undefined }): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<{ id: string }>(
      'INSERT INTO readiness_evidence (kind, scope, reference, sha256, summary, signer, valid_until, entered_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [e.kind, e.scope ?? null, e.reference, e.sha256, e.summary ?? '', e.signer, e.validUntil ?? null, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'evidence.entered', entityType: 'readiness_evidence', entityId: r.rows[0]!.id, payload: { kind: e.kind, scope: e.scope ?? null, signer: e.signer } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}
export async function confirmEvidence(db: Db, p: Principal, id: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE readiness_evidence SET confirmed_by = $2, confirmed_at = now() WHERE id = $1', [id, p.userId]);
    if (r.rowCount === 0) throw Object.assign(new Error('evidence not found'), { statusCode: 404 });
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'evidence.confirmed', entityType: 'readiness_evidence', entityId: id });
  }, { kind: 'staff' });
}

export interface ReadinessItem { id: string; title: string; status: 'met' | 'missing' | 'expired' | 'blocked_by_design'; blocking: boolean; detail: string }
export interface ReadinessReport { at: string; readyForLiveMoney: false; reasonNotReady: string[]; items: ReadinessItem[] }

export interface ReadinessContext { now?: Date; alertNotifierConfigured: boolean; mode: string; maxAgeDays?: { restoreDrill: number; rehearsal: number; loadTest: number; pentest: number } }

/**
 * The go-live checklist, computed from facts. It can say "not ready" and why; in THIS build it can never say "ready", because live
 * mode does not exist (R8): turning it on is a code change, made only after every item below is met, recorded as a decision.
 */
export async function readinessReport(db: Db, ctx: ReadinessContext): Promise<ReadinessReport> {
  const now = ctx.now ?? new Date(); const age = ctx.maxAgeDays ?? { restoreDrill: 30, rehearsal: 90, loadTest: 90, pentest: 365 };
  const items: ReadinessItem[] = [];
  const add = (id: string, title: string, ok: boolean, detail: string, blocking = true, expired = false) => items.push({ id, title, status: ok ? 'met' : expired ? 'expired' : 'missing', blocking, detail });
  const evidence = async (kind: EvidenceKind, scope?: string) => (await db.query<{ signer: string; entered_by: string; confirmed_by: string; valid_until: Date | null; reference: string }>(
    `SELECT signer, entered_by, confirmed_by, valid_until, reference FROM readiness_evidence WHERE kind = $1 AND confirmed_by IS NOT NULL AND (($2::text IS NULL AND scope IS DISTINCT FROM 'liquidity_auction') OR scope = $2) ORDER BY created_at DESC`, [kind, scope ?? null])).rows;
  const unexpired = <T extends { valid_until: Date | null }>(rows: T[]) => rows.filter((r) => !r.valid_until || r.valid_until.getTime() + 86_400_000 > now.getTime());

  /** met if confirmed and in date; 'expired' if it was confirmed but has lapsed; otherwise missing. */
  const need = async (id: string, title: string, kind: EvidenceKind, scope?: string, missing = 'not on file') => {
    const all = await evidence(kind, scope); const live = unexpired(all);
    add(id, title, live.length > 0, live[0] ? (kind.startsWith('signoff') ? `signed by ${live[0].signer}` : `on file: ${live[0].reference}`) : all.length ? 'on file but expired' : missing, true, all.length > 0);
    return live;
  };
  await need('legal_opinion', 'Written legal opinion on licensing and permitted activity, for every country in scope', 'legal_opinion');

  const partners = (await db.query<{ adapter_key: string }>('SELECT DISTINCT adapter_key FROM partner ORDER BY 1')).rows.map((r) => r.adapter_key);
  const real = partners.filter((k) => !k.startsWith('sim-'));
  add('real_partners', 'At least one real, non-simulated partner at each end of the first corridor', real.length >= 2, real.length ? `${real.length} partner record(s) not marked as simulated` : `only simulated partners exist (${partners.join(', ') || 'none'})`);
  const conf = (await db.query<{ adapter_key: string }>('SELECT DISTINCT adapter_key FROM adapter_conformance WHERE ok')).rows.map((r) => r.adapter_key).filter((k) => !k.startsWith('sim-'));
  add('adapter_conformance', 'Each real partner adapter passes the conformance suite against the partner’s sandbox', real.length > 0 && real.every((k) => conf.includes(k)), real.length ? `passing: ${conf.join(', ') || 'none'}` : 'no real adapter exists: needs the partner’s written specification and sandbox access');
  for (const k of real) await need(`agreement:${k}`, `Signed agreement with ${k}`, 'partner_agreement', k);

  const sl = await need('signoff_legal', 'Go-live sign-off: legal', 'signoff_legal');
  const sc = await need('signoff_compliance', 'Go-live sign-off: compliance', 'signoff_compliance');
  const st = await need('signoff_technical', 'Go-live sign-off: technical', 'signoff_technical');
  const signers = [sl[0]?.signer, sc[0]?.signer, st[0]?.signer].filter(Boolean);
  add('signoff_distinct', 'The three sign-offs are by three different people', signers.length === 3 && new Set(signers).size === 3, signers.length === 3 ? (new Set(signers).size === 3 ? 'three different people' : 'the same person signed more than once') : 'waiting for all three');

  await need('pentest', 'Independent penetration test report on file, with no unresolved critical finding', 'pentest_report', undefined, 'not on file (scope: docs/security/pentest-scope.md)');
  add('data_location', 'Data hosting location decided for each country', (await evidence('data_location_decision')).length > 0, 'a recorded decision, with its legal basis');
  add('screening_provider', 'Identity and screening providers chosen', (await evidence('screening_provider_decision')).length > 0, 'a recorded decision');
  add('incident_contacts', 'On-call and incident contacts recorded', (await evidence('incident_contacts')).length > 0, 'who is paged, and who decides, outside office hours');

  const drill = async (kind: string, days: number) => (await db.query<{ at: Date }>("SELECT at FROM drill_run WHERE kind = $1 AND ok AND at > $2::timestamptz - make_interval(days => $3) ORDER BY at DESC LIMIT 1", [kind, now, days])).rows[0];
  const [rd, rh, lt] = [await drill('restore_drill', age.restoreDrill), await drill('unknown_payout_rehearsal', age.rehearsal), await drill('load_test', age.loadTest)];
  add('restore_drill', `A backup was restored and verified within the last ${age.restoreDrill} days`, !!rd, rd ? `last passed ${rd.at.toISOString()}` : 'no passing drill in the window');
  add('unknown_payout_rehearsal', `The unknown-payout runbook was rehearsed within the last ${age.rehearsal} days`, !!rh, rh ? `last passed ${rh.at.toISOString()}` : 'no passing rehearsal in the window');
  add('load_test', `A load test passed within the last ${age.loadTest} days`, !!lt, lt ? `last passed ${lt.at.toISOString()}` : 'no passing load test in the window');
  const integ = (await db.query<{ ok: boolean; at: Date }>('SELECT ok, at FROM integrity_run ORDER BY at DESC LIMIT 1')).rows[0];
  add('integrity', 'The latest integrity check passed, within the last day', !!integ?.ok && now.getTime() - integ.at.getTime() < 26 * 3600_000, integ ? `${integ.ok ? 'passed' : 'FAILED'} at ${integ.at.toISOString()}` : 'never run');
  add('alerting', 'Alerts reach a person (a notifier is configured)', ctx.alertNotifierConfigured, ctx.alertNotifierConfigured ? 'configured' : 'only the log: nobody is woken');
  const critical = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM alert_event WHERE resolved_at IS NULL AND severity = 'critical'")).rows[0]!.n;
  add('no_critical_alerts', 'No critical alert is open', critical === 0, critical ? `${critical} open` : 'none open');
  items.push({ id: 'live_mode', title: 'Live mode exists in this build', status: 'blocked_by_design', blocking: true, detail: `this build runs in ${ctx.mode} mode and refuses any other (R8); enabling live money is a deliberate code change, made only when every item above is met, with a decision record` });

  const missing = items.filter((i) => i.blocking && i.status !== 'met');
  return { at: now.toISOString(), readyForLiveMoney: false, reasonNotReady: missing.map((i) => i.title), items };
}
