'use server';
import { api } from '@/lib/api';
import { attempt, FormError, text } from '@/lib/act';
import { toMinorUnits } from '@/lib/format';

const back = (f: FormData, fallback: string) => text(f, 'back') || fallback;
const safeBack = (p: string) => (/^\/console[\w\-/?=&%]*$/.test(p) ? p : '/console');
const post = async (f: FormData, path: string, body: unknown) => { await api(path, { method: 'POST', idempotencyKey: text(f, 'idem'), body }); return ''; };
const reasonOf = (f: FormData) => { const r = text(f, 'reason'); if (r.length < 5) throw new FormError('Please write a reason (at least 5 characters).'); return r; };

// ---- exceptions
export async function resolveExceptionAction(f: FormData) {
  const to = safeBack(back(f, '/console/exceptions'));
  await attempt(() => to, 'Exception closed.', to, () => post(f, `/v1/ops/exceptions/${text(f, 'id')}/resolve`, { resolution: reasonOf(f) }));
}

// ---- compliance actions on a payment
export async function complianceAction(f: FormData) {
  const id = text(f, 'id'); const act = text(f, 'act'); const to = `/console/payments/${id}`;
  if (!['hold', 'release', 'refund', 'reject'].includes(act)) throw new Error('unknown action');
  await attempt(() => to, 'Done. It is on the payment’s record.', to, () => post(f, `/v1/compliance/payments/${id}/${act}`, { reason: reasonOf(f) }));
}

// ---- organisations
export async function createOrganisationAction(f: FormData) {
  await attempt((id) => `/console/organisations/${id}`, 'Organisation created. It cannot pay until it is verified.', '/console/organisations', async () => {
    const o = await api<{ id: string }>('/v1/organisations', { method: 'POST', idempotencyKey: text(f, 'idem'), body: { legalName: text(f, 'legalName'), country: text(f, 'country'), registrationNumber: text(f, 'registrationNumber') } });
    return o.id;
  });
}
export async function kybAction(f: FormData) {
  const id = text(f, 'id'); const to = `/console/organisations/${id}`;
  await attempt(() => to, 'Recorded.', to, () => post(f, `/v1/organisations/${id}/kyb`, { status: text(f, 'status'), reason: reasonOf(f) }));
}
export async function screenOrganisationAction(f: FormData) {
  const id = text(f, 'id'); const to = `/console/organisations/${id}`;
  await attempt(() => to, 'Screening finished. See the result below.', to, () => post(f, `/v1/compliance/organisations/${id}/screen`, undefined));
}
export async function riskTierAction(f: FormData) {
  const id = text(f, 'id'); const to = `/console/organisations/${id}`;
  await attempt(() => to, 'Risk tier updated.', to, () => post(f, `/v1/compliance/organisations/${id}/risk-tier`, { tier: text(f, 'tier'), reason: reasonOf(f) }));
}
export async function addMembershipAction(f: FormData) {
  const id = text(f, 'organisationId'); const to = `/console/organisations/${id}`;
  await attempt(() => to, 'User added.', to, async () => {
    const paymentLimits = (['UGX', 'KES', 'RWF', 'TZS'] as const).map((c) => [c, text(f, `limit_${c}`)] as const).filter(([, v]) => v !== '').map(([currency, v]) => ({ currency, amount: toMinorUnits(v, currency) }));
    return post(f, '/v1/admin/memberships', { userId: text(f, 'userId'), organisationId: id, role: text(f, 'role'), paymentLimits });
  });
}

// ---- netting and reconciliation
export async function runNettingAction(f: FormData) {
  await attempt(() => '/console/netting', 'Netting run finished.', '/console/netting', () => post(f, '/v1/ops/netting-runs', {}));
}
export async function acceptFxMoveAction(f: FormData) {
  await attempt(() => '/console/netting', 'Accepted. The transfer will go ahead.', '/console/netting', () => post(f, `/v1/ops/netting-batches/${text(f, 'id')}/accept-fx-move`, { reason: reasonOf(f) }));
}
export async function reconcileAction(f: FormData) {
  await attempt((r) => `/console/reconciliation${r}`, 'Reconciliation finished.', '/console/reconciliation', async () => {
    const days = Math.min(Math.max(Number.parseInt(text(f, 'days') || '2', 10) || 2, 1), 31);
    const to = new Date(); const from = new Date(to.getTime() - days * 86_400_000);
    const r = await api<Record<string, number>>('/v1/ops/reconciliations', { method: 'POST', idempotencyKey: text(f, 'idem'), body: { adapterKey: text(f, 'adapterKey'), from: from.toISOString(), to: to.toISOString() } });
    return `?matched=${r.matched}&exceptions=${r.exceptions}&breaks=${r.positionBreaks}&reconciled=${r.reconciledPayments}`;
  });
}

// ---- two-person administration
export async function confirmAction(f: FormData) {
  const kind = text(f, 'kind'); const path = { approval: 'approvals', fee: 'fees', account: 'partner-accounts', setting: 'stablecoin-settings', provider: 'liquidity-providers', evidence: 'evidence', closure: 'attempt-closures' }[kind];
  if (!path) throw new Error('unknown item');
  if (kind === 'closure') {   // this one asks the provider again, and may refuse: say which
    await attempt(() => '/console/admin', 'Done.', '/console/admin', async () => {
      const r = await api<{ result: 'closed' | 'refused' }>(`/v1/admin/${path}/${text(f, 'id')}/confirm`, { method: 'POST', idempotencyKey: text(f, 'idem') });
      if (r.result === 'refused') throw new FormError('Refused: the provider now reports this transfer as paid (or it had already ended), so it was left to settle normally. Nothing was closed.');
      return '';
    });
    return;
  }
  await attempt(() => '/console/admin', 'Confirmed.', '/console/admin', () => post(f, `/v1/admin/${path}/${text(f, 'id')}/confirm`, undefined));
}
export async function enterApprovalAction(f: FormData) {
  await attempt(() => '/console/admin', 'Entered. A different administrator must confirm it before it counts.', '/console/admin', () => post(f, '/v1/admin/approvals', {
    country: text(f, 'country'), rail: text(f, 'rail'), reference: text(f, 'reference'), evidenceFile: text(f, 'evidenceFile'), validFrom: new Date(text(f, 'validFrom')).toISOString(), validTo: new Date(text(f, 'validTo')).toISOString() }));
}
export async function enterFeeAction(f: FormData) {
  await attempt(() => '/console/admin', 'Entered. A different administrator must confirm it before it applies.', '/console/admin', () => {
    const bps = Number.parseInt(text(f, 'bps'), 10); const src = text(f, 'sourceCountry'); const dst = text(f, 'destinationCountry');
    if (!Number.isInteger(bps) || bps < 0 || bps > 1000) throw new FormError('Enter the fee in basis points (0 to 1000; 35 means 0.35%).');
    return post(f, '/v1/admin/fees', { bps, validFrom: new Date(text(f, 'validFrom')).toISOString(), ...(src && dst ? { sourceCountry: src, destinationCountry: dst } : {}) });
  });
}
export async function enterPartnerAccountAction(f: FormData) {
  await attempt(() => '/console/admin', 'Entered. A different administrator must confirm it before it is used.', '/console/admin', () => post(f, '/v1/admin/partner-accounts', {
    adapterKey: text(f, 'adapterKey'), currency: text(f, 'currency'), details: { account_number: text(f, 'account_number'), bank_name: text(f, 'bank_name') } }));
}

// ---- liquidity, stablecoin and go-live evidence (administrators; every one needs a second person)
export async function enterStablecoinSettingAction(f: FormData) {
  await attempt(() => '/console/admin', 'Entered. A different administrator must confirm it before it applies.', '/console/admin', () => {
    const maxDepegBps = Number.parseInt(text(f, 'maxDepegBps'), 10); const confirmSeconds = Number.parseInt(text(f, 'confirmSeconds'), 10);
    if (!Number.isInteger(maxDepegBps) || maxDepegBps < 1 || maxDepegBps > 500) throw new FormError('The peg tolerance is 1 to 500 basis points.');
    if (!Number.isInteger(confirmSeconds) || confirmSeconds < 60 || confirmSeconds > 86_400) throw new FormError('The time allowed is 60 to 86,400 seconds.');
    return post(f, '/v1/admin/stablecoin-settings', { maxDepegBps, confirmSeconds, validFrom: new Date(text(f, 'validFrom')).toISOString(), reason: reasonOf(f) });
  });
}
export async function enterProviderApprovalAction(f: FormData) {
  await attempt(() => '/console/admin', 'Entered. A different administrator must confirm it before the provider can bid.', '/console/admin', () => post(f, '/v1/admin/liquidity-providers', {
    adapterKey: text(f, 'adapterKey'), debtorCurrency: text(f, 'debtorCurrency'), creditorCurrency: text(f, 'creditorCurrency'), reference: text(f, 'reference'), evidenceFile: text(f, 'evidenceFile'),
    validFrom: new Date(text(f, 'validFrom')).toISOString(), validTo: new Date(text(f, 'validTo')).toISOString() }));
}
/** The document itself is never stored: its fingerprint is computed here, from the file the administrator chose, and only the fingerprint and where the document is kept are recorded. */
export async function enterEvidenceAction(f: FormData) {
  await attempt(() => '/console/admin', 'Recorded. A different administrator must confirm it before it counts.', '/console/admin', async () => {
    const file = f.get('document');
    if (!(file instanceof File) || file.size === 0) throw new FormError('Choose the signed document. It is not kept: only its fingerprint is recorded.');
    if (file.size > 25 * 1024 * 1024) throw new FormError('That file is larger than 25 MB.');
    const { createHash } = await import('node:crypto');
    const sha256 = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
    const scope = text(f, 'scope'); const validUntil = text(f, 'validUntil'); const summary = text(f, 'summary');
    return post(f, '/v1/admin/evidence', { kind: text(f, 'kind'), reference: text(f, 'reference'), signer: text(f, 'signer'), sha256, ...(scope ? { scope } : {}), ...(validUntil ? { validUntil } : {}), ...(summary ? { summary } : {}) });
  });
}

// ---- operations: auctions and stuck stablecoin attempts
export async function openAuctionAction(f: FormData) {
  const to = '/console/netting';
  await attempt(() => to, 'The auction is open. Bids stay hidden until the deadline; nothing is sent for this transfer until it closes.', to, () => post(f, `/v1/ops/netting-batches/${text(f, 'id')}/auction`, undefined));
}
export async function proposeClosureAction(f: FormData) {
  const to = '/console/netting'; const evidence = text(f, 'evidence');
  if (evidence.length < 30) throw new FormError('Write what the provider confirmed, who said it, when, and where it is kept (at least 30 characters).');
  await attempt(() => to, 'Proposed. An administrator must confirm it; the provider is asked again at that moment.', to, () => post(f, `/v1/ops/netting-batches/${text(f, 'id')}/close-stablecoin-attempt`, { evidence }));
}

// ---- advisory flags: a reviewer says whether a flag was useful (this is how the flags are measured)
export async function feedbackAction(f: FormData) {
  const to = '/console/insights'; const verdict = text(f, 'verdict');
  if (!['useful', 'not_useful'].includes(verdict)) throw new Error('unknown verdict');
  await attempt(() => to, 'Thank you. Your verdict is on the record and helps tune the flags.', to, () => post(f, `/v1/ops/insights/payments/${text(f, 'id')}/feedback`, { verdict, note: reasonOf(f) }));
}
