'use server';
import { api } from '@/lib/api';
import { attempt, FormError, text } from '@/lib/act';
import { toMinorUnits } from '@/lib/format';

export async function createPaymentAction(f: FormData) {
  const [src, dst, currency] = text(f, 'corridor').split('>');
  const beneficiaryId = text(f, 'beneficiaryId');
  await attempt((id) => `/payments/${id}`, 'Draft created. Check it, then submit it.', '/payments/new', async () => {
    if (!src || !dst || !currency) throw new FormError('Choose where the payment goes.');
    if (!beneficiaryId) throw new FormError('Choose a recipient.');
    const amount = toMinorUnits(text(f, 'amount'), currency);
    const invRef = text(f, 'invoiceReference'); const invAmt = text(f, 'invoiceAmount');
    const p = await api<{ id: string }>('/v1/payments', { method: 'POST', idempotencyKey: text(f, 'idem'), body: { ...(invRef ? { invoiceReference: invRef } : {}), ...(invAmt ? { invoiceAmount: toMinorUnits(invAmt, currency) } : {}), beneficiaryId, amount: { amount, currency }, sourceCountry: src, destinationCountry: dst, rail: 'local_netting' } });
    return p.id;
  });
}
const simple = (path: (id: string) => string, msg: string) => async (f: FormData) => {
  const id = text(f, 'id');
  await attempt(() => `/payments/${id}`, msg, `/payments/${id}`, async () => { await api(path(id), { method: 'POST', idempotencyKey: text(f, 'idem') }); return id; });
};
export const submitAction = simple((id) => `/v1/payments/${id}/submit`, 'Submitted. We are checking it now.');
export const approveAction = simple((id) => `/v1/payments/${id}/approve`, 'Approved. We are preparing the payment instructions.');
export const requoteAction = simple((id) => `/v1/payments/${id}/requote`, 'New quote ready. It needs approving again.');
