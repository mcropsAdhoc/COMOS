import { startMockPartnerHost } from '@mnada/simulators';

// MOCK_PARTNERS="sim-bank-ug:4101,sim-bank-ke:4102"   API_URL=http://localhost:3000   MOCK_AUTO_SETTLE_SECONDS=3   MOCK_HOST=127.0.0.1
// The secret for each partner is mock-secret-<key>: public and worthless, because these are mocks. Put the same names in PARTNER_ENDPOINTS.
const list = (process.env.MOCK_PARTNERS ?? 'sim-bank-ug:4101,sim-bank-ke:4102').split(',').map((x) => x.trim()).filter(Boolean);
for (const item of list) {
  const [key, port] = item.split(':'); if (!key || !/^\d+$/.test(port ?? '')) throw new Error(`MOCK_PARTNERS entry "${item}" must be key:port`);
  await startMockPartnerHost({ adapterKey: key, displayName: key.replace(/^sim-/, '').replace(/-/g, ' '), secret: `mock-secret-${key}`, host: process.env.MOCK_HOST ?? '127.0.0.1', port: Number(port),
    ...(process.env.API_URL ? { apiUrl: process.env.API_URL } : {}), rates: [['UGX', 'KES', '0.0345'], ['KES', 'UGX', '28.9']],   // the same sample rates the FX simulator quotes, so a transfer's cost matches its estimate
    autoSettleSeconds: Number(process.env.MOCK_AUTO_SETTLE_SECONDS ?? 3), log: (l) => console.log(l) });
}
console.log('mock partners are running. They are not real: no real partner API is modelled.');
