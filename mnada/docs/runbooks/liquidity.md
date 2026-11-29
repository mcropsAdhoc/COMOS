# Runbook: partner pool liquidity

**Alerts:** `pool_below_minimum`, `payments_queued_for_liquidity`.

The ledger records Mnada's **position at each partner** (R1); Mnada holds no customer money itself. A payout is blocked at the database if it would take a pool below its floor.

1. Check the pool balance and reservations on the console.
2. Ask the partner to confirm the real balance against our position (statement).
3. To rebalance: instruct a rebalancing transfer. It goes through the policy engine (`purpose: 'rebalancing'`) and needs the usual approvals. Do not edit pool rows.
4. If our position and the partner's differ, stop and treat it as a reconciliation break.
