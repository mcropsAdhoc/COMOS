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
  const kind = text(f, 'kind'); const path = { approval: 'approvals', fee: 'fees', account: 'partner-accounts' }[kind];
  if (!path) throw new Error('unknown item');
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
