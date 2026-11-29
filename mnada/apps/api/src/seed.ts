import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';

export const SEEDS_DIR = fileURLToPath(new URL('../../../db/seeds', import.meta.url));

/** Applies one seed file (idempotent SQL). Development and simulator environments only. */
export async function applySeed(db: Db, name = '0001_dev.sql', dir = SEEDS_DIR): Promise<void> {
  await db.query(await readFile(`${dir}/${name}`, 'utf8'));
}
