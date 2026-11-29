import type { Metadata } from 'next';
import { Shell } from '@/components/shell';
import { Card, Field, first } from '@/components/ui';
import { isBusiness, requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Statements' };

export default async function Statements({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/statements');
  if (!isBusiness(s)) return <Shell session={s}><p className="flash err">This page is for your organisation’s users.</p></Shell>;
  return (
    <Shell session={s} current="/statements">
      <h1>Statements</h1>
      <Card>
        <p>Download every payment with its amounts, fee, rate and status as a spreadsheet file. Amounts are exact; nothing is rounded for display.</p>
        <form method="get" action="/statements/csv">
          <Field id="from" label="From (optional)"><input id="from" name="from" type="date" defaultValue={first(q.from)} /></Field>
          <Field id="to" label="Up to, not including (optional)"><input id="to" name="to" type="date" defaultValue={first(q.to)} /></Field>
          <p><button type="submit">Download CSV</button></p>
        </form>
      </Card>
    </Shell>
  );
}
