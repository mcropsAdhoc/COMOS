import Link from 'next/link';
import type { ReactNode } from 'react';
import { STATUS } from '@/lib/format';

export function Badge({ state }: { state: string }) {
  const s = STATUS[state];
  return <span className={`badge ${s?.tone ?? 'info'}`}>{s?.label ?? state}</span>;
}
export function Flash({ msg, err }: { msg?: string | undefined; err?: string | undefined }) {
  if (err) return <p className="flash err" role="alert">{err}</p>;
  if (msg) return <p className="flash ok" role="status">{msg}</p>;
  return null;
}
export const Card = ({ title, children }: { title?: string; children: ReactNode }) => <section className="card">{title ? <h2 style={{ marginTop: 0 }}>{title}</h2> : null}{children}</section>;
export function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return <div><label htmlFor={id}>{label}</label>{children}{hint ? <p className="hint">{hint}</p> : null}</div>;
}
export const Pager = ({ href, cursor, label = 'Older' }: { href: string; cursor: string | null; label?: string }) =>
  cursor ? <p><Link className="btn secondary" href={`${href}${href.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`}>{label}</Link></p> : null;
export const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
