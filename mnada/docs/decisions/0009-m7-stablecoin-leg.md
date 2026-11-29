# 0009: M7, the stablecoin leg

## Scope and what it is not
- The stablecoin leg is the **residual (rebalancing) transfer between two partner pools**, which is where the plan puts it ("residual route is chosen by policy and cost: bank, PAPSS, or stablecoin where allowed"). Customer payments are not routed over stablecoin. Policy and the database still guard a customer payment with `rail = 'stablecoin'` (R2), but no payment path uses it.
- Mnada **does not hold tokens or private keys**. The licensed provider on each side converts, moves the token and reports one result. The ledger records only partner positions (R1); the closing journal and FX difference work exactly as for a bank residual, from the debit and credit the provider reports.
- **There is no real testnet or sandbox adapter.** `StablecoinRail` has a simulator that models the chain failures. A public testnet behind a licensed provider's sandbox needs that provider's specification, sandbox and agreement, which do not exist here. "Testnet transfer reconciles" is demonstrated on the simulator, and the conformance suite is the gate a real adapter must pass.

## Design
- `StablecoinRail extends PayoutAdapter` with `quote(token)` (price as decimal text) and `cancel(key)`. Instruction, status by our key, statements and webhooks are the same as any partner, so reconciliation and the unknown-result rules apply unchanged.
- `settlement_attempt` (migration 0007) records each try with its own idempotency key. A unique index allows at most one live-or-paid try per transfer. The attempt insert re-checks R2 in the database (`stablecoin_permitted` for both countries) at the moment the intent is committed.
- **Fallback** moves a transfer from stablecoin to bank exactly once, with a **new key**, only when every stablecoin try is closed as failed or cancelled. A trigger enforces: no live/paid try, a stablecoin try on record, a new key, restart as pending with no external reference.
- Before sending: token approved for the corridor, provider supports it, price within the peg tolerance, approvals current. Any failure falls back at once because nothing was sent.
- After sending: success settles as usual; a provider-reported failure falls back; unconfirmed past the time limit asks to cancel, and **only a confirmed cancel permits fallback**. "Too late" keeps waiting and raises an exception; a payment that later appears on a statement for a closed try raises `paid_after_attempt_ended`.
- Integrity checks gained three: one live-or-paid try per transfer, succeeded transfers have a paid try on their rail, fallbacks leave nothing live.

## Departures and limits
- Peg tolerance and confirm time are deployment settings (`STABLECOIN_MAX_DEPEG_BPS`, `STABLECOIN_CONFIRM_SECONDS`), not two-person-approved configuration. Loosening them needs a deploy; consider moving them to approved configuration before any real provider.
- The depeg measure uses the provider's quoted price only. A real integration should add an independent price source.
- A stuck transfer proven failed off-system is closed by an engineer with the provider's written evidence; there is no console action for it yet.
- No console pages for stablecoin state; the data is in `settlement_attempt` and the exception queue.
- Whether Mnada's role in a stablecoin leg needs its own licence is a legal question (R3, R8); none of this is a statement that it does not.

## Acceptance
Testnet-style transfer reconciles (simulator): yes. Removing an approval or the flag stops new transfers: yes, in the engine and in the database. An in-flight failure falls back without paying twice: yes, tested for chain failure, lost answer, stuck-and-too-late, confirmed cancel, and a provider that pays anyway.
