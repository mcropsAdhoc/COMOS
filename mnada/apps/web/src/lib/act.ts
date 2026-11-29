import 'server-only';
import { redirect } from 'next/navigation';
import { userMessage } from './api';

const q = (kind: 'msg' | 'err', text: string) => `${kind}=${encodeURIComponent(text)}`;
export const withParam = (path: string, kind: 'msg' | 'err', text: string) => `${path}${path.includes('?') ? '&' : '?'}${q(kind, text)}`;

/**
 * Runs a form action and sends the person back with a plain message. `redirect` works by throwing, so it is called
 * outside the try block. Raw errors never reach the page: `userMessage` decides what a person may see.
 */
export async function attempt(okPath: (result: string) => string, okMsg: string, errPath: string, fn: () => Promise<string>): Promise<never> {
  let result: string;
  try { result = await fn(); }
  catch (e) { redirect(withParam(errPath, 'err', e instanceof Error && e.name === 'FormError' ? e.message : userMessage(e))); }
  redirect(withParam(okPath(result), 'msg', okMsg));
}
export class FormError extends Error { constructor(m: string) { super(m); this.name = 'FormError'; } }
export const text = (f: FormData, k: string): string => String(f.get(k) ?? '').trim();
