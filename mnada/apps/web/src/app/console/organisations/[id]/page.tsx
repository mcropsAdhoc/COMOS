import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Button, ReasonForm } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { countryName } from '@/lib/format';
import { requireSession } from '@/lib/session';
import { addMembershipAction, kybAction, riskTierAction, screenOrganisationAction } from '../../actions';

export const metadata: Metadata = { title: 'Organisation' };
interface Org { id: string; legalName: string; country: string; registrationNumber: string; kybStatus: string; screeningStatus: string; riskTier: string }
interface Member { userId: string; role: string; limits: Array<{ currency: string; amount: string }> }
const ROLES = ['business_maker', 'business_approver'];
// What compliance may do from each verification status. The database enforces the same graph.
const KYB_STEPS: Record<string, Array<[string, string]>> = {
  pending: [['in_review', 'Start review']], in_review: [['verified', 'Verify'], ['rejected', 'Reject']],
  verified: [['suspended', 'Suspend']], suspended: [['verified', 'Verify again'], ['rejected', 'Reject']], rejected: [],
};

export default async function OrganisationPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params; const q = await searchParams; const here = `/console/organisations/${id}`; const s = await requireSession(here);
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'administrator')) return <Forbidden session={s} />;
  const [orgs, members] = await Promise.all([api<{ items: Org[] }>('/v1/ops/organisations', { next: here }), api<{ items: Member[] }>(`/v1/ops/organisations/${id}/memberships`, { next: here })]);
  const o = orgs.items.find((x) => x.id === id);
  if (!o) return <Shell session={s}><p className="flash err">Organisation not found.</p></Shell>;
  const compliance = allowed(s, 'compliance_officer');
  return (
    <Shell session={s} current="/console/organisations">
      <h1>{o.legalName}</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <Card>
        <dl className="kv"><dt>Country</dt><dd>{countryName(o.country)}</dd><dt>Registration</dt><dd>{o.registrationNumber}</dd><dt>Verification</dt><dd><strong>{o.kybStatus}</strong></dd><dt>Screening</dt><dd><strong>{o.screeningStatus}</strong></dd><dt>Risk tier</dt><dd>{o.riskTier}</dd><dt>Organisation id</dt><dd>{o.id}</dd></dl>
        <p className="hint">An organisation can pay only when it is verified and its screening is clear.</p>
      </Card>
      {compliance ? (
        <Card title="Verification">
          <Button action={screenOrganisationAction} fields={{ id }} label="Run screening now" secondary />
          {(KYB_STEPS[o.kybStatus] ?? []).map(([status, label]) => <ReasonForm key={status} action={kybAction} fields={{ id, status }} label={label} danger={status === 'rejected'} secondary={status === 'suspended'} />)}
          <h2>Risk tier</h2>
          <form action={riskTierAction}>
            <input type="hidden" name="id" value={id} /><input type="hidden" name="idem" value={randomUUID()} />
            <Field id="tier" label="Tier"><select id="tier" name="tier" defaultValue={o.riskTier}>{['low', 'medium', 'high', 'prohibited'].map((t) => <option key={t}>{t}</option>)}</select></Field>
            <Field id="tier-reason" label="Reason (kept on the record)"><input id="tier-reason" name="reason" required minLength={5} autoComplete="off" /></Field>
            <p><button type="submit" className="secondary">Set risk tier</button></p>
          </form>
        </Card>) : null}
      <Card title="Users">
        <table className="stack"><thead><tr><th>User</th><th>Role</th><th>Limits</th></tr></thead><tbody>
          {members.items.map((m) => <tr key={`${m.userId}${m.role}`}><td data-label="User">{m.userId}</td><td data-label="Role">{m.role}</td><td data-label="Limits">{m.limits.map((l) => `${l.currency} ${l.amount} (minor units)`).join(', ') || 'none: cannot pay or approve'}</td></tr>)}
        </tbody></table>
        {allowed(s, 'administrator') ? (
          <form action={addMembershipAction}>
            <h2>Add a user</h2>
            <input type="hidden" name="organisationId" value={id} /><input type="hidden" name="idem" value={randomUUID()} />
            <Field id="userId" label="User id (as the identity provider names them)"><input id="userId" name="userId" required autoComplete="off" /></Field>
            <Field id="role" label="Role"><select id="role" name="role">{ROLES.map((r) => <option key={r}>{r}</option>)}</select></Field>
            <p className="hint">Limits per payment. Leave a currency empty to give no authority in it.</p>
            {['UGX', 'KES', 'RWF', 'TZS'].map((c) => <Field key={c} id={`limit_${c}`} label={`Limit in ${c}`}><input id={`limit_${c}`} name={`limit_${c}`} inputMode="decimal" autoComplete="off" /></Field>)}
            <p><button type="submit">Add user</button></p>
          </form>) : null}
      </Card>
    </Shell>
  );
}
