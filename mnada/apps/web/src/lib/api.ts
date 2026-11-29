import 'server-only';
import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { config } from './config';
import { getSession, loginUrl } from './session';

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown) { super(message); }
}

/** Calls the API as the signed-in user. A missing or expired sign-in sends the user to sign in again. */
export async function api<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown; idempotencyKey?: string; next?: string } = {}): Promise<T> {
  const s = await getSession();
  if (!s) redirect(loginUrl(init.next ?? '/'));
  const method = init.method ?? 'GET';
  const r = await fetch(`${config.apiUrl}${path}`, {
    method, cache: 'no-store',
    headers: { authorization: `Bearer ${s.token}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method === 'POST' ? { 'idempotency-key': init.idempotencyKey ?? randomUUID() } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (r.status === 401) redirect(loginUrl(init.next ?? '/'));
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { error?: { code?: string; message?: string; details?: unknown } };
    throw new ApiError(r.status, e.error?.code ?? 'error', e.error?.message ?? 'Something went wrong', e.error?.details);
  }
  return (await r.json()) as T;
}

/** The raw response, for downloads. */
export async function apiRaw(path: string): Promise<Response> {
  const s = await getSession();
  if (!s) redirect(loginUrl('/'));
  return fetch(`${config.apiUrl}${path}`, { headers: { authorization: `Bearer ${s.token}` }, cache: 'no-store' });
}

/** A message safe to show a person. Internal detail is never passed through. */
export function userMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'policy_denied') return 'This payment is not possible right now. Please contact support if you think it should be.';
    if (e.code === 'maker_checker') return 'Someone other than the person who created a payment must approve it.';
    if (e.code === 'limit_exceeded') return e.message;
    if (e.code === 'quote_refused') return 'We cannot give a quote at the moment. Please try again shortly.';
    if (e.code === 'validation_failed') return 'Please check what you entered.';
    if (e.status === 403) return 'You are not allowed to do that.';
    if (e.status === 404) return 'That could not be found.';
    if (e.status === 409 || e.status === 422) return e.message;
  }
  return 'Something went wrong. Please try again.';
}
