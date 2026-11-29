import 'server-only';

/** Server-side settings. Nothing here reaches the browser. */
export const config = {
  appUrl: process.env.APP_URL ?? 'http://localhost:3001',
  apiUrl: process.env.API_URL ?? 'http://localhost:3000',
  /** Where the browser is sent to sign in. */
  oidcPublic: process.env.OIDC_ISSUER_PUBLIC ?? 'http://localhost:8081',
  /** Where this server talks to the identity provider (may differ inside a private network). */
  oidcInternal: process.env.OIDC_ISSUER_INTERNAL ?? process.env.OIDC_ISSUER_PUBLIC ?? 'http://localhost:8081',
  clientId: process.env.OIDC_CLIENT_ID ?? 'mnada-web',
  secureCookies: (process.env.APP_URL ?? '').startsWith('https://'),
  simulator: (process.env.MNADA_MODE ?? 'simulator') === 'simulator',
};
