import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAuditChain } from './audit.js';
import { createBeneficiary, revealAccountDetails } from './beneficiaries.js';
import { KeyRing, LocalKeyProvider, decryptJson, encryptJson } from './crypto.js';
import { fieldKeyUsage, rotateFieldKeys } from './key-rotation.js';
import { confirmPartnerAccount, currentPartnerAccount, enterPartnerAccount } from './partner-accounts.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { admin1, admin2, makeWorld, ops, principal } from './test-fixtures.js';

const b64 = () => randomBytes(32).toString('base64');
describe('KeyRing', () => {
  const a = b64(); const b = b64();
  it('encrypts under the current key and still reads what an older key wrote', () => {
    const old = new KeyRing({ id: 'k1', base64: a }); const blob = encryptJson(old, { x: 1 }, 'row:1');
    const ring = new KeyRing({ id: 'k2', base64: b }, [{ id: 'k1', base64: a }]);
    expect(decryptJson(ring, 'k1', blob, 'row:1')).toEqual({ x: 1 });
    expect(ring.keyId).toBe('k2'); expect(ring.ids().sort()).toEqual(['k1', 'k2']);
    expect(() => decryptJson(new KeyRing({ id: 'k2', base64: b }), 'k1', blob, 'row:1')).toThrow(/unknown key id k1/);   // an old key that was dropped too early
  });
  it('refuses a malformed ring', () => {
    expect(() => new KeyRing({ id: 'k1', base64: a }, [{ id: 'k1', base64: b }])).toThrow(/twice/);
    expect(() => new KeyRing({ id: 'K 1', base64: a })).toThrow(/bad key id/);
    expect(() => new KeyRing({ id: 'k1', base64: 'AAAA' })).toThrow(/32 bytes/);
    expect(() => KeyRing.fromConfig({ FIELD_ENCRYPTION_KEY: a, FIELD_ENCRYPTION_KEY_ID: 'k2', FIELD_ENCRYPTION_OLD_KEYS: 'nonsense' })).toThrow(/id:base64/);
    expect(KeyRing.fromConfig({ FIELD_ENCRYPTION_KEY: a, FIELD_ENCRYPTION_KEY_ID: 'k2', FIELD_ENCRYPTION_OLD_KEYS: `k1:${b}` }).ids().sort()).toEqual(['k1', 'k2']);
  });
});

describe.skipIf(!TEST_DB_URL)('rotating the field-encryption key', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let orgId: string; let maker: ReturnType<typeof principal>;
  const k1 = b64(); const k2 = b64();
  const ring1 = new KeyRing({ id: 'k1', base64: k1 });
  const ring2 = new KeyRing({ id: 'k2', base64: k2 }, [{ id: 'k1', base64: k1 }]);
  const benIds: string[] = [];
  beforeAll(async () => {
    ({ pool: db, drop } = await createTestDb());
    const w = await makeWorld(db, { keys: new LocalKeyProvider(k1, 'k1') } /* the world's own data is under k1 too */); orgId = w.orgId; maker = w.maker;
    for (let i = 0; i < 5; i++) benIds.push((await createBeneficiary(db, ring1, maker, { organisationId: orgId, name: `Supplier ${i}`, country: 'KE', payoutMethod: 'bank', accountDetails: { bank: 'SIMBANK', account_number: `00112233${i}` } })).id);
    const acct = await enterPartnerAccount(db, ring1, admin1, { adapterKey: 'sim-bank-ke', currency: 'KES', details: { account_number: 'SETTLE-ROT-1', bank_name: 'Sim' } }); await confirmPartnerAccount(db, admin2, acct);
  });
  afterAll(async () => { await drop(); });

  it('re-encrypts everything under the new key, with the data unchanged, and a dry run changes nothing', async () => {
    expect(await fieldKeyUsage(db)).toMatchObject({ beneficiary: { k1: 6 }, partner_account: { k1: 1 } });   // 5 here plus the world's own
    const dry = await rotateFieldKeys(db, ring2, { dryRun: true });
    expect(dry.rotated).toBeGreaterThan(0); expect((await fieldKeyUsage(db)).beneficiary).toEqual({ k1: 6 });
    const r = await rotateFieldKeys(db, ring2, { batch: 2 });                      // small batches: each row is its own transaction
    expect(r).toMatchObject({ rotated: 7, unreadable: [] });
    expect(await fieldKeyUsage(db)).toEqual({ beneficiary: { k2: 6 }, partner_account: { k2: 1 } });
    expect(await revealAccountDetails(db, ring2, ops, benIds[3]!)).toEqual({ bank: 'SIMBANK', account_number: '001122333' });
    expect(await currentPartnerAccount(db, ring2, 'sim-bank-ke', 'KES')).toEqual({ account_number: 'SETTLE-ROT-1', bank_name: 'Sim' });
    expect(await verifyAuditChain(db)).toBeNull();
    expect((await db.query("SELECT count(*)::int AS n FROM audit_event WHERE action='keys.rotated'")).rows[0].n).toBe(7);
  });
  it('is safe to run again, and once everything is on the new key the old key can be dropped', async () => {
    expect(await rotateFieldKeys(db, ring2)).toMatchObject({ rotated: 0, unreadable: [] });
    const retired = new KeyRing({ id: 'k2', base64: k2 });                          // k1 removed from the ring
    expect(await revealAccountDetails(db, retired, ops, benIds[0]!)).toMatchObject({ bank: 'SIMBANK' });
    await expect(revealAccountDetails(db, ring1, ops, benIds[0]!)).rejects.toThrow();   // and the old key alone no longer opens anything
  });
  it('a row it cannot read is reported and left exactly as it was; the rest still rotate', async () => {
    const k3 = b64(); const ring3 = new KeyRing({ id: 'k3', base64: k3 }, [{ id: 'k2', base64: k2 }]);   // k1 is gone
    const lost = (await createBeneficiary(db, ring1, maker, { organisationId: orgId, name: 'Old data', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: 'LOST-1' } })).id;   // written under k1
    const before = (await db.query('SELECT account_details, key_id FROM beneficiary WHERE id=$1', [lost])).rows[0];
    const r = await rotateFieldKeys(db, ring3);
    expect(r.unreadable).toEqual([expect.objectContaining({ table: 'beneficiary', id: lost, reason: expect.stringMatching(/unknown key id k1/) })]);
    expect(r.rotated).toBe(7);                                                      // everything still on k2 moved to k3
    expect((await db.query('SELECT account_details, key_id FROM beneficiary WHERE id=$1', [lost])).rows[0]).toEqual(before);
    expect((await db.query("SELECT count(*)::int AS n FROM beneficiary WHERE key_id='k3'")).rows[0].n).toBe(6);
  });
  it('a damaged or swapped ciphertext is reported, never "fixed": it is bound to its own row', async () => {
    const ringN = new KeyRing({ id: 'k4', base64: b64() }, [{ id: 'k3', base64: ring2.keyFor('k2').toString('base64') }]);   // (k3 unknown on purpose)
    void ringN;
    const ring = new KeyRing({ id: 'k5', base64: b64() }, [{ id: 'k2', base64: k2 }]);
    const [a, b] = benIds as [string, string];
    const c = await db.connect();
    try {   // swap two rows' ciphertext behind the system's back, inside a rolled-back transaction
      await c.query('BEGIN'); await c.query('ALTER TABLE beneficiary DISABLE TRIGGER USER');
      await c.query("UPDATE beneficiary SET account_details = (SELECT account_details FROM beneficiary WHERE id=$2), key_id='k2' WHERE id=$1", [a, b]);
      const fixed = await rotateFieldKeys(c as never, ring);
      expect(fixed.unreadable.some((u) => u.id === a)).toBe(true);                    // the wrong row's data does not decrypt: reported
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
  it('the database door is narrow: no re-key flag, no change; with it, only the ciphertext and key id', async () => {
    const id = benIds[1]!; const original = (await db.query('SELECT account_details FROM beneficiary WHERE id=$1', [id])).rows[0].account_details as Buffer; const blob = Buffer.concat([original, Buffer.from('x')]);   // different ciphertext
    await expect(db.query("UPDATE beneficiary SET account_details=$2, key_id='kx' WHERE id=$1", [id, blob])).rejects.toThrow(/immutable/);
    const run = async (sql: string, params: unknown[]) => { const c = await db.connect(); try { await c.query('BEGIN'); await c.query("SELECT set_config('app.rekey','on',true)"); await c.query(sql, params); await c.query('ROLLBACK'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
    await expect(run("UPDATE beneficiary SET account_details=$2 WHERE id=$1", [id, blob])).rejects.toThrow(/immutable/);                 // same key id: not a re-key
    await expect(run("UPDATE beneficiary SET account_details=$2, key_id='kx', name='Someone else' WHERE id=$1", [id, blob])).rejects.toThrow(/immutable/);   // a re-key may change nothing else
    await expect(run("UPDATE partner_account SET key_id='kx', adapter_key='sim-other'", [])).rejects.toThrow(/immutable/);
    await run("UPDATE beneficiary SET account_details=$2, key_id='kx' WHERE id=$1", [id, blob]);                                         // allowed, then rolled back
  });
});
