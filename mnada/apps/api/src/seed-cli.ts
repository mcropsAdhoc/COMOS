import { createPool } from './db.js';
import { applySeed } from './seed.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
if ((process.env.MNADA_MODE ?? 'simulator') !== 'simulator') throw new Error('seeds are for simulator mode only');
const db = createPool(url);
try { await applySeed(db); console.log('seed applied'); } finally { await db.end(); }
