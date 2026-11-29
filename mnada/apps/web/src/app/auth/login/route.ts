import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { config } from '@/lib/config';
import { authorizeUrl, newLogin, safeNext } from '@/lib/oidc';
import { OIDC_COOKIE } from '@/lib/session';

export async function GET(req: NextRequest) {
  const login = newLogin();
  const next = safeNext(req.nextUrl.searchParams.get('next'));
  // The verifier stays on the server side of the browser: an httpOnly cookie, readable only when the provider sends the user back.
  (await cookies()).set(OIDC_COOKIE, JSON.stringify({ state: login.state, verifier: login.verifier, next }), { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/auth', maxAge: 600 });
  return NextResponse.redirect(authorizeUrl(login));
}
