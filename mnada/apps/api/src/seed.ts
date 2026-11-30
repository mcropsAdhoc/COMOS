import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { CurrencyCode } from '@mnada/shared';
import { createAccount, createPool, postJournal } from './ledger.js';
import { type Db, withTransaction } from './db.js';

export const SEEDS_DIR = fileURLToPath(new URL('../../../db/seeds', import.meta.url));

/** Simulated, partner-owned pools (plan §13 default): the partner funds the destination pool, we only record the position. */
const SIMULATED_POOLS: Array<{ partner: string; currency: CurrencyCode; opening: bigint }> = [
  { partner: 'sim-bank-ug', currency: 'UGX', opening: 0n },
  { partner: 'sim-bank-ke', currency: 'KES', opening: 5_000_000_000n },   // KES 50,000,000.00
  { partner: 'sim-bank-ug', currency: 'KES', opening: 0n },
  { partner: 'sim-bank-ke', currency: 'UGX', opening: 0n },
];

/** Applies the dev seed (idempotent): SQL config, then simulated pools with their opening positions. Simulator mode only. */
export async function applySeed(db: Db, name = '0001_dev.sql', dir = SEEDS_DIR): Promise<void> {
  await db.query(await readFile(`${dir}/${name}`, 'utf8'));
  for (const p of SIMULATED_POOLS) {
    await withTransaction(db, async (tx) => {
      const pool = await createPool(tx, p.partner, p.currency);
      if (p.opening > 0n) {
        const funding = await createAccount(tx, `partner_funding:${p.partner}:${p.currency}`, p.currency, 'payable');
        await postJournal(tx, { idempotencyKey: `seed-open:${p.partner}:${p.currency}`, description: 'simulated opening position', entries: [
          { accountId: pool.ledgerAccountId, currency: p.currency, amount: p.opening }, { accountId: funding, currency: p.currency, amount: -p.opening }] });
      }
    });
  }
  // The seed's own configuration rows are the starting point, not a change someone must explain: record them as acknowledged, by the seed.
  await db.query(`INSERT INTO config_change_ack (up_to_change, acknowledged_by, note)
    SELECT max(id), 'seed', 'initial simulator seed (db/seeds)' FROM config_change HAVING max(id) > COALESCE((SELECT max(up_to_change) FROM config_change_ack), 0)`);
}
