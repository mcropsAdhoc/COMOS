import type { CurrencyCode } from '@mnada/shared';
import type { Queryable } from './db.js';
import { createAccount } from './ledger.js';

/** The ledger records positions held at partners; none of these is a balance Mnada holds (R1). */
export interface CurrencyAccounts { customerFunds: string; feeIncome: string; fxPosition: string; suspense: string }

export async function currencyAccounts(tx: Queryable, c: CurrencyCode): Promise<CurrencyAccounts> {
  return {
    customerFunds: await createAccount(tx, `customer_funds:${c}`, c, 'payable'),   // owed back to payers until paid out
    feeIncome: await createAccount(tx, `fee_income:${c}`, c, 'fee_income'),
    fxPosition: await createAccount(tx, `fx_position:${c}`, c, 'fx_position'),
    suspense: await createAccount(tx, `suspense:${c}`, c, 'suspense'),
  };
}

export async function poolFor(tx: Queryable, adapterKey: string, c: CurrencyCode): Promise<{ id: string; ledgerAccountId: string; minimumLevel: bigint } | null> {
  const r = await tx.query<{ id: string; ledger_account_id: string; minimum_level: string }>(
    'SELECT id, ledger_account_id, minimum_level FROM pool_account WHERE partner_ref = $1 AND currency = $2', [adapterKey, c]);
  const row = r.rows[0];
  return row ? { id: row.id, ledgerAccountId: row.ledger_account_id, minimumLevel: BigInt(row.minimum_level) } : null;
}
