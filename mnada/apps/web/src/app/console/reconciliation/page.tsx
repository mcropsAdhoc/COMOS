import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { requireSession } from '@/lib/session';
import { reconcileAction } from '../actions';

export const metadata: Metadata = { title: 'Reconciliation' };

export default async function Reconciliation({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/reconciliation');
  if (!allowed(s, 'mnada_operations', 'partner_operator')) return <Forbidden session={s} />;
  const result = first(q.msg) && first(q.matched) !== undefined ? new URLSearchParams({ m: first(q.matched)!, e: first(q.exceptions) ?? '0', b: first(q.breaks) ?? '0', r: first(q.reconciled) ?? '0' }) : null;
  return (
    <Shell session={s} current="/console/reconciliation">
      <h1>Reconciliation</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      {result ? <Card title="Result"><dl className="kv"><dt>Lines matched</dt><dd>{result.get('m')}</dd><dt>Exceptions raised</dt><dd>{result.get('e')} {Number(result.get('e')) > 0 ? <Link href="/console/exceptions">Review</Link> : null}</dd><dt>Position breaks</dt><dd>{result.get('b')}</dd><dt>Payments now confirmed</dt><dd>{result.get('r')}</dd></dl></Card> : null}
      <form className="card" action={reconcileAction}>
        <input type="hidden" name="idem" value={randomUUID()} />
        <p>Compare a partner’s statement with our records, to the smallest unit. Anything that does not match becomes an exception.</p>
        <Field id="adapterKey" label="Partner" hint="The partner’s key, for example sim-bank-ke."><input id="adapterKey" name="adapterKey" required pattern="[a-z0-9-]+" autoComplete="off" /></Field>
        <Field id="days" label="Days to cover"><input id="days" name="days" inputMode="numeric" defaultValue="2" /></Field>
        <p><button type="submit">Reconcile</button></p>
      </form>
    </Shell>
  );
}
