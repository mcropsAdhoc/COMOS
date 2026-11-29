import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { COUNTRIES } from '@/lib/format';
import { hasAny, requireSession } from '@/lib/session';
import { addBeneficiaryAction } from '../actions';

export const metadata: Metadata = { title: 'Add a recipient' };

export default async function NewBeneficiary({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/beneficiaries/new');
  if (!hasAny(s, 'business_maker')) return <Shell session={s}><p className="flash err">Only people who create payments can add recipients.</p></Shell>;
  const countries = Object.entries(COUNTRIES).map(([c, n]) => <option key={c} value={c}>{n}</option>);
  return (
    <Shell session={s} current="/beneficiaries">
      <h1>Add a recipient</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <form className="card" action={addBeneficiaryAction}>
        <h2 style={{ marginTop: 0 }}>Bank account</h2>
        <input type="hidden" name="idem" value={randomUUID()} /><input type="hidden" name="method" value="bank" />
        <Field id="b-name" label="Legal name"><input id="b-name" name="name" required autoComplete="off" /></Field>
        <Field id="b-country" label="Country"><select id="b-country" name="country">{countries}</select></Field>
        <Field id="b-bank" label="Bank name"><input id="b-bank" name="bank_name" required autoComplete="off" /></Field>
        <Field id="b-acct" label="Account number"><input id="b-acct" name="account_number" inputMode="numeric" required autoComplete="off" /></Field>
        <p><button type="submit">Add bank account</button></p>
      </form>
      <form className="card" action={addBeneficiaryAction}>
        <h2 style={{ marginTop: 0 }}>Mobile money</h2>
        <input type="hidden" name="idem" value={randomUUID()} /><input type="hidden" name="method" value="mobile_money" />
        <Field id="m-name" label="Legal name"><input id="m-name" name="name" required autoComplete="off" /></Field>
        <Field id="m-country" label="Country"><select id="m-country" name="country">{countries}</select></Field>
        <Field id="m-phone" label="Phone number" hint="With the country code, for example +256…"><input id="m-phone" name="phone_number" inputMode="tel" required autoComplete="off" /></Field>
        <p><button type="submit">Add mobile money</button></p>
      </form>
      <Card><p className="hint">Details are encrypted when saved. Every recipient is checked before a first payment goes ahead.</p></Card>
    </Shell>
  );
}
