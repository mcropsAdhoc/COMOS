const appUrl = process.env.APP_URL ?? 'http://localhost:3001';
/** @type {import('next').NextConfig} */
export default {
  transpilePackages: ['@mnada/shared'],
  poweredByHeader: false,
  experimental: { serverActions: { allowedOrigins: [new URL(appUrl).host] } },
  async headers() {
    return [{ source: '/(.*)', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'same-origin' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'self'" },
    ] }];
  },
};
