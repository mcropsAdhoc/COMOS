import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Shell } from '@/components/shell';
import { Field, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { countryName } from '@/lib/format';
import { hasAny, requireSession } from '@/lib/session';
import type { BeneficiaryRow, Corridor, Page } from '@/lib/types';
import { createPaymentAction } from '../actions';

export const metadata: Metadata = { title: 'New payment' };

export default async function NewPayment({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/payments/new');
  if (!hasAny(s, 'business_maker')) return <Shell session={s}><p className="flash err">Only people who create payments can use this page.</p></Shell>;
  const [corridors, bens] = await Promise.all([api<Page<Corridor>>('/v1/corridors', { next: '/payments/new' }), api<Page<BeneficiaryRow>>('/v1/beneficiaries', { next: '/payments/new' })]);
  return (
    <Shell session={s} current="/payments/new">
      <h1>New payment</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      {bens.items.length === 0 ? <p className="flash err" role="alert">Add a recipient first. <Link href="/beneficiaries/new">Add a recipient</Link></p> : null}
      <form className="card" action={createPaymentAction}>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="corridor" label="Where is the money going?">
          <select id="corridor" name="corridor" required>
            {corridors.items.map((c) => <option key={`${c.sourceCountry}${c.destinationCountry}`} value={`${c.sourceCountry}>${c.destinationCountry}>${c.sourceCurrency}`}>{countryName(c.sourceCountry)} to {countryName(c.destinationCountry)} (you pay in {c.sourceCurrency})</option>)}
          </select>
        </Field>
        <Field id="beneficiaryId" label="Recipient">
          <select id="beneficiaryId" name="beneficiaryId" required>
            {bens.items.map((b) => <option key={b.id} value={b.id}>{b.name} ({countryName(b.country)})</option>)}
          </select>
        </Field>
        <Field id="invoiceReference" label="Invoice number (optional)" hint="The invoice this pays. It helps catch an invoice paid twice. It never blocks a payment.">
          <input id="invoiceReference" name="invoiceReference" autoComplete="off" maxLength={60} pattern="[A-Za-z0-9._/ \-]{1,60}" />
        </Field>
        <Field id="invoiceAmount" label="Invoice amount (optional)" hint="In the currency you pay. If it differs from the amount you pay, a reviewer may take a look.">
          <input id="invoiceAmount" name="invoiceAmount" inputMode="decimal" autoComplete="off" />
        </Field>
        <Field id="amount" label="Amount you pay" hint="Without decimals for UGX and RWF; up to 2 decimals for KES and TZS. You will see the fee and what the recipient gets before anyone approves.">
          <input id="amount" name="amount" inputMode="decimal" autoComplete="off" required />
        </Field>
        <p><button type="submit">Create draft</button></p>
      </form>
    </Shell>
  );
}
