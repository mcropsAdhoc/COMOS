import { redirect } from 'next/navigation';
import Link from 'next/link';
import { Shell } from '@/components/shell';
import { Flash, first } from '@/components/ui';
import { getSession, isBusiness, isStaff } from '@/lib/session';

export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await getSession();
  if (s && isBusiness(s)) redirect('/payments');
  if (s && isStaff(s)) redirect('/console');
  return (
    <Shell session={s}>
      <h1>Pay businesses across East Africa</h1>
      <Flash err={first(q.err)} />
      <section className="card">
        <p>Send a payment in your own currency. The recipient is paid in theirs, by a licensed partner in their country.</p>
        <ul>
          <li>Two people in your organisation: one creates the payment, a different one approves it.</li>
          <li>You see the fee, the rate and the amount the recipient gets before you approve.</li>
          <li>Every step is recorded, and you can download a statement.</li>
        </ul>
        {s ? <p className="flash err" role="alert">Your account has no access to any screen yet. Ask your administrator to give you a role.</p> : null}
        <p><Link className="btn" href="/auth/login">Sign in</Link></p>
      </section>
    </Shell>
  );
}
