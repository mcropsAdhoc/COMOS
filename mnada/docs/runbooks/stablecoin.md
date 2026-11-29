# Runbook: the stablecoin leg

Applies to residual (rebalancing) transfers whose rail is `stablecoin`. Customer payments are not routed over stablecoin in this build.
**Exceptions that open the critical alert `exceptions_money_or_records`:** `stablecoin_stuck`, `stablecoin_depeg_in_flight`, `stablecoin_failed_no_fallback`, `paid_after_attempt_ended`. `stablecoin_depeg` and `policy_blocked` are informational: the system already acted.

Alerts also show on the console's Alerts page; the go-live position is on the Readiness page.

## What the system does by itself
- It uses stablecoin only if the flag is on, both countries hold a current two-person approval, the corridor has an approved token, both ends are licensed providers, and the token price is within `STABLECOIN_MAX_DEPEG_BPS` (default 50) of 1. The database checks the approvals again at the moment the intent is committed, before the provider is called.
- **Anything that stops it before the call** (approval removed or lapsed, flag off, no token, provider does not support it, depeg, provider rejects) sends the transfer by the bank rail instead, with a **new idempotency key**. Nothing was sent, so nothing can be paid twice.
- **A chain failure the provider reports as failed** also falls back to bank: the provider says it did not and will not pay.
- **A transfer unconfirmed after `STABLECOIN_CONFIRM_SECONDS`** (default 900) is asked to cancel. Only a provider answer of *cancelled* allows the fallback.
- The database allows one fallback per transfer, and only when no stablecoin try is live or paid.

## Alerts and what to do
| Exception | Meaning | Action |
|---|---|---|
| `stablecoin_stuck` | Unconfirmed past the limit and the provider says it is **too late to cancel**. It may still confirm. | **Do not send it another way.** Ask the provider in writing for the chain transaction and its status. If they confirm it failed and will never execute, record their written confirmation, then ask engineering to close the attempt with that evidence; the bank fallback then proceeds. If it confirms, the system settles it. Never override with a manual bank transfer. |
| `stablecoin_depeg_in_flight` | The token left its peg while money is on the chain. | Nothing is re-sent. Ask the provider for the conversion rate that applied; reconcile the debit afterwards. A debit outside tolerance is an exception from reconciliation. |
| `stablecoin_failed_no_fallback` | Stablecoin cannot be used and no allowed bank route exists. | Nothing was sent. Compliance and operations decide the route (for example enter a missing approval or partner account, two-person). The batch is in `needs_attention`. |
| `paid_after_attempt_ended` | A partner statement shows a transfer we had closed as not paid. **Possible double payment.** | Stop. Compare the two statement lines for the batch. Ask the provider to return the duplicate in writing. Raise a compliance incident. Do not close the exception without the provider's written answer. |
| `residual_unknown` | The provider has no record under our key. | Ask the provider; see `unknown-payout.md`. |

## Switching it off in an emergency
Set the `stablecoin` feature flag to off (admin). New transfers fall back to bank at once. Transfers already on the chain keep resolving; they are never re-sent.

## Never
- Send an in-flight stablecoin transfer by another route because it is slow.
- Reuse the stablecoin idempotency key for the bank attempt.
- Change a token, corridor or approval to "make it work" without the two-person process.
