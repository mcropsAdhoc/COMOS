import { buildDevIdp } from './dev-idp.js';

const port = Number(process.env.DEV_IDP_PORT ?? 8081);
const issuer = process.env.OIDC_ISSUER ?? `http://localhost:${port}`;
const { app } = await buildDevIdp({
  mode: process.env.MNADA_MODE ?? 'simulator', issuer, audience: process.env.OIDC_AUDIENCE ?? 'mnada-api', clientId: process.env.OIDC_CLIENT_ID ?? 'mnada-web',
  redirectUris: (process.env.OIDC_REDIRECT_URIS ?? 'http://localhost:3001/auth/callback').split(','),
});
await app.listen({ port, host: '0.0.0.0' });
console.log(`development identity provider on ${issuer} (simulator only)`);
