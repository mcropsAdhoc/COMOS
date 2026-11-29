'use server';
import { api } from '@/lib/api';
import { attempt, FormError, text } from '@/lib/act';

export async function addBeneficiaryAction(f: FormData) {
  const method = text(f, 'method') === 'mobile_money' ? 'mobile_money' : 'bank';
  await attempt(() => '/beneficiaries', 'Recipient added. It is checked before the first payment.', '/beneficiaries/new', async () => {
    const name = text(f, 'name'); const country = text(f, 'country');
    if (!name) throw new FormError('Enter the recipient’s legal name.');
    const accountDetails: Record<string, string> = method === 'bank'
      ? { bank_name: text(f, 'bank_name'), account_number: text(f, 'account_number') } : { phone_number: text(f, 'phone_number') };
    if (Object.values(accountDetails).some((v) => !v)) throw new FormError('Fill in the account details.');
    await api('/v1/beneficiaries', { method: 'POST', idempotencyKey: text(f, 'idem'), body: { name, country, payoutMethod: method, accountDetails } });
    return '';
  });
}
