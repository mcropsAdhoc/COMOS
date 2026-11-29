import { randomUUID } from 'node:crypto';
import type { ReactNode } from 'react';

/** A small form with a reason box, a fresh idempotency key (so a double tap does not act twice) and a button. */
export function ReasonForm({ action, fields, label, danger, secondary, back, reasonLabel = 'Reason (kept on the record)' }: {
  action: (f: FormData) => Promise<void>; fields: Record<string, string>; label: string; danger?: boolean; secondary?: boolean; back?: string; reasonLabel?: string;
}) {
  const id = `r-${Object.values(fields).join('-')}-${label}`.replace(/[^\w-]/g, '').slice(0, 60);
  return (
    <form action={action} style={{ margin: '.5rem 0' }}>
      {Object.entries(fields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      {back ? <input type="hidden" name="back" value={back} /> : null}
      <input type="hidden" name="idem" value={randomUUID()} />
      <label htmlFor={id}>{reasonLabel}</label>
      <input id={id} name="reason" required minLength={5} autoComplete="off" />
      <p><button type="submit" className={danger ? 'danger' : secondary ? 'secondary' : ''}>{label}</button></p>
    </form>
  );
}
export const Button = ({ action, fields, label, secondary }: { action: (f: FormData) => Promise<void>; fields?: Record<string, string>; label: string; secondary?: boolean }): ReactNode => (
  <form action={action}>
    {Object.entries(fields ?? {}).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
    <input type="hidden" name="idem" value={randomUUID()} />
    <button type="submit" className={secondary ? 'secondary' : ''}>{label}</button>
  </form>
);
