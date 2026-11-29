import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { config } from '@/lib/config';
import { exchangeCode, safeNext } from '@/lib/oidc';
import { OIDC_COOKIE, setSession } from '@/lib/session';

const back = (path: string) => NextResponse.redirect(new URL(path, config.appUrl), 303);

export async function GET(req: NextRequest) {
  const jar = await cookies();
  const raw = jar.get(OIDC_COOKIE)?.value;
  jar.delete(OIDC_COOKIE);
  const code = req.nextUrl.searchParams.get('code'); const state = req.nextUrl.searchParams.get('state');
  if (!raw || !code || !state) return back('/?err=Sign-in+was+not+completed.+Please+try+again.');
  let saved: { state: string; verifier: string; next: string };
  try { saved = JSON.parse(raw); } catch { return back('/?err=Sign-in+was+not+completed.+Please+try+again.'); }
  if (saved.state !== state) return back('/?err=Sign-in+was+not+completed.+Please+try+again.');   // the response was not to our request
  try {
    const t = await exchangeCode(code, saved.verifier);
    await setSession(t.accessToken, t.expiresIn);
  } catch { return back('/?err=Sign-in+was+not+completed.+Please+try+again.'); }
  return back(safeNext(saved.next));
}
