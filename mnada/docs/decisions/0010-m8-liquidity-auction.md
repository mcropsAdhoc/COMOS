# 0010: M8, the liquidity auction (departure from the plan's condition)

## The departure
The plan lists the auction as "Later" and says: *start only after legal advice on whether running it needs a licence.* There is no such advice in this repo. On the founder's explicit instruction the auction was built now, **on simulators only**. To keep the plan's intent, the condition moved from process into the database:
- The `liquidity_auction` feature flag (off) cannot be switched on, and no auction row can be inserted, unless a **confirmed (two-person), unexpired legal opinion with scope `liquidity_auction`** is on file as readiness evidence.
- That scoped opinion does **not** count as the general legal opinion the go-live gate needs.
- Building it is not a statement that it is lawful for Mnada to run it. Whether the auction makes Mnada a trading venue, a payment intermediary or a money transmitter is a question for counsel, listed below.

## What was built
- A residual is auctioned **after** it has been planned and **before** it is sent. Netting never waits for it: with no auction, no valid bid, or the flag off, the residual goes by its planned route.
- **Providers** are partners of type `liquidity_provider`, approved per currency pair by two administrators, with a valid licence date. Policy never treats them as corridor partners. They hold no position of ours (R1).
- **Bids** are the provider's all-in debit in the debtor's currency for delivering the exact amount. They are stored encrypted with a commitment hash; the database refuses to reveal or change one before the deadline, and refuses bids after it.
- **Award:** lowest valid bid within a reserve (estimate plus `AUCTION_RESERVE_BPS`, default 100). The winner must still be approved and licensed at close and again at the moment of instruction. The database refuses any winner but the lowest valid bid, and refuses to hand a transfer to a provider no auction awarded.
- **Execution** uses the same residual flow, ledger and reconciliation: a `LiquidityProvider` is a payout adapter with `requestBid`. The debtor partner's statement shows a `:debit` line and the creditor's a `:credit` line. A provider that charges anything other than its bid is a mismatch and nothing is posted.
- One auction per residual, ever. A tie is broken by earlier bid, then provider key.

## Limits
- Simulators only. No real provider, no real bids; real providers need specifications and agreements.
- "Sealed" protects bids from other bidders and from staff reading the database before the deadline. The application process holds the plaintext briefly when it collects a bid; a hostile operator of the worker could read it.
- An auction does not search for the best route against the bank or stablecoin price; it only compares providers. A reserve guards against bad prices.
- A winner whose approval lapses before instruction is stopped, not replaced by the runner-up; a person decides.
- No console pages. Operations use the API.
- The auction adds counterparty and conflict-of-interest questions (does Mnada earn from the spread? who sees bids?). Not addressed in code.

## Questions for counsel before the flag can be turned on
Licensing for running a bidding venue; whether receiving bids and selecting a winner is regulated activity in each country; disclosure to customers and partners; record-keeping and fairness duties; whether the providers need their own approvals for this role.
