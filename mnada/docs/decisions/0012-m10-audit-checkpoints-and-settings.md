# 0012: M10, audit checkpoints, approved stablecoin settings, liquidity console

The plan has no M10. This milestone closes the code-only gaps left by 0008 to 0011.

## Audit chain at scale
- Verification now reads the log in pages, so memory stays flat however long it grows.
- `audit_checkpoint` (append-only) records a verified point. The worker's hourly integrity pass re-checks **only events added since the last checkpoint**, plus the checkpointed event itself (recomputed, not just compared).
- **Honest limit:** a routine pass cannot see damage to rows *before* the checkpoint. The worker therefore re-verifies the whole chain every `FULL_AUDIT_EVERY_SECONDS` (default 24 hours), and `runIntegrity` defaults to the full pass for restores and on-demand checks. The report says which pass ran. A checkpoint is never written over a break.
- The audit chain stays a single global chain behind one lock; this does not remove that serialisation point, which the load test showed is not the bottleneck at the tested rate.

## Stablecoin tolerances
Peg tolerance and confirm time are now `stablecoin_setting` rows: entered by one administrator, confirmed by a different one, valid from a time, never edited or deleted. The newest confirmed setting in force wins; with none, the deployment values apply. Loosening a tolerance is a recorded two-person act. This changes behaviour: once a setting is approved, the environment values no longer apply.

## Console
`/console/liquidity` shows the tolerances in force and where they came from, recent auctions (bid amounts stay hidden until the deadline) and stablecoin tries with how each ended.

## Still open
Real adapters; legal opinion, agreements, penetration test, go-live sign-off; key management service; point-in-time recovery; rate limiting shared across processes; a console action to close a stuck stablecoin attempt on a provider's written evidence (deliberately not built: it would let a person override a provider's own answer); Docker and Compose never run; OIDC proven only against the dev provider.
