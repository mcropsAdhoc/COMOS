import Link from 'next/link';
import type { ReactNode } from 'react';
import { type Session, hasAny, isBusiness } from '@/lib/session';

const links = (s: Session): Array<[string, string]> => {
  if (isBusiness(s)) return [['/payments', 'Payments'], ['/payments/new', 'New payment'], ['/beneficiaries', 'Recipients'], ['/statements', 'Statements']];
  const l: Array<[string, string]> = [['/console', 'Overview'], ['/console/payments', 'Payments'], ['/console/exceptions', 'Exceptions'], ['/console/alerts', 'Alerts'], ['/console/insights', 'Insights']];
  if (hasAny(s, 'mnada_operations', 'partner_operator')) l.push(['/console/netting', 'Netting'], ['/console/liquidity', 'Auctions and stablecoin'], ['/console/reconciliation', 'Reconciliation']);
  if (hasAny(s, 'mnada_operations', 'compliance_officer', 'administrator')) l.push(['/console/organisations', 'Organisations']);
  if (hasAny(s, 'mnada_operations', 'compliance_officer', 'administrator')) l.push(['/console/readiness', 'Readiness']);
  if (hasAny(s, 'administrator')) l.push(['/console/admin', 'Admin']);
  return l;
};

export function Shell({ session, current, children }: { session: Session | null; current?: string; children: ReactNode }) {
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top"><div className="wrap bar">
        <Link className="brand" href="/">Mnada</Link>
        {session ? <nav aria-label="Main">{links(session).map(([href, label]) => <Link key={href} href={href} {...(current === href ? { 'aria-current': 'page' as const } : {})}>{label}</Link>)}</nav> : null}
        {session ? <form className="who" method="post" action="/auth/logout"><span>{session.userId}</span><button className="secondary" type="submit">Sign out</button></form> : null}
      </div></header>
      <main id="main" className="wrap">{children}</main>
      <footer><div className="wrap">Mnada coordinates payments between licensed partners and keeps the records. Mnada does not hold your money: your payment is received and paid out by our partners.</div></footer>
    </>
  );
}
