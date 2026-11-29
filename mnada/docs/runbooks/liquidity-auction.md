# Runbook: the liquidity auction

**Alert:** `auction_overdue`. **Exceptions:** `auction_no_award`, `auction_provider_unapproved`, `residual_amount_mismatch`.
The auction is simulator-only in this build and cannot be switched on without a confirmed legal opinion scoped `liquidity_auction` (see decision 0010).

## How it works
1. A residual has been planned and not sent. Operations open the auction (`POST /v1/ops/netting-batches/:id/auction`). Every provider approved for that currency pair is asked once. Bids are stored encrypted; nobody can read a price until the deadline.
2. While the auction is open nothing is sent for that residual.
3. At the deadline the worker opens the bids, excludes any that are dearer than the reserve, expired, in the wrong currency, or from a provider no longer approved or licensed, and awards the **lowest all-in debit**. A tie goes to the earlier bid, then the provider key. The database refuses any other winner.
4. The winner executes the transfer like any partner (status by our key, statements, no blind retry) at **exactly** its bid. A different debit is a mismatch: nothing is posted.

## When things go wrong
| Situation | What to do |
|---|---|
| `auction_overdue` | The worker is not closing auctions. Check it (`outbox.md`); closing is safe to repeat. |
| `auction_no_award` | No valid bid. The residual goes by its planned route; check why (providers declined, reserve too tight, approvals lapsed). One auction per residual: there is no re-run. |
| `auction_provider_unapproved` | The winner lost its approval or licence before it was instructed. **Nothing was sent.** Compliance decides; re-approving (two-person) lets the sweep send it. |
| `residual_amount_mismatch` on an auctioned transfer | The provider charged a different amount than it bid. Treat as in `unknown-payout.md`: do not correct the ledger; get the provider's written explanation and the difference returned. |
| Result unknown after a timeout | Same rule as every payout: ask by our key; never send again. |

## Never
- Award by hand, edit a bid, or move a residual to another provider after the award.
- Open an auction for a residual already sent, or enable the feature without the legal opinion on file.
