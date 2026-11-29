# 0011: M9, closing gaps from M6 to M8

The plan has no M9. This milestone adds no product feature; it closes gaps the earlier decision records listed.

## Done
- **Console pages** for alerts and for go-live readiness (read-only, staff only; businesses cannot open them). The readiness page says plainly that this build cannot declare itself ready, because live mode does not exist (R8). Covered by a browser test.
- **Conformance suites** for the stablecoin rail (`quote`, `cancel`, chain failure, wrong token, idempotency) and for liquidity providers (valid bids, declining, executing at exactly the agreed debit). Each check was shown to catch a broken provider, including one that answers *cancelled* for a transfer that already paid, which would make Mnada pay twice by bank. A sandbox that cannot simulate a needed behaviour fails the check.
- A catch-all handler on the restore drill's scratch pool, after one unhandled error when the scratch database was dropped.

## Still open (unchanged)
Real partner, provider and stablecoin adapters; legal opinion, agreements, penetration test and go-live sign-off; key management service; point-in-time recovery; rate limiting shared across processes; peg tolerance and confirm time as two-person-approved configuration (still deployment settings); a console action to close a stuck stablecoin attempt on a provider's written evidence (still an engineer's task); console pages for auctions and stablecoin attempts; Docker and Compose never run; the OIDC client proven only against the dev provider.
