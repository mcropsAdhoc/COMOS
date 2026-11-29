import { SimulatedPartner } from '@mnada/simulators';
import { describe, expect, it } from 'vitest';
import { recordConformance, runConformance } from './conformance.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';

describe.skipIf(!TEST_DB_URL)('conformance result is kept', () => {
  it('stores the report for the adapter', async () => {
    const t = await createTestDb();
    const sim = new SimulatedPartner('sim-conf-rec');
    const rep = await runConformance({ key: sim.adapterKey, adapter: sim, currency: 'UGX', driver: {
      async buyerPays(r, a) { sim.buyerPays(r, a); }, async settleAll() { sim.settleAll(); }, async webhooks() { return sim.drainWebhooks(); },
      forgeWebhook: () => sim.forge({ eventId: 'x', type: 'payout.succeeded', externalRef: 'y', occurredAt: new Date().toISOString(), sequence: 1 }),
      loseNextResponse(when) { sim.next(when === 'before' ? 'timeout_before' : 'timeout_after'); } } });
    await recordConformance(t.pool, rep);
    const r = await t.pool.query('SELECT ok, suite_version FROM adapter_conformance WHERE adapter_key = $1', ['sim-conf-rec']);
    expect(r.rows[0]).toMatchObject({ ok: true, suite_version: '1' });
    await t.drop();
  });
});
