# Runbook: partner outage, licence or approval expiry

**Alerts:** `partner_licence_expiring`, `approval_expiring`.

## Outage
1. Confirm with the partner's status page/contact. Record the incident time.
2. Payments continue to queue; outbox retries back off. Do not mass-retry by hand.
3. Consider disabling the corridor (admin, two-person change) if the outage is long, so customers are not quoted.
4. After recovery: check `unknown-payout.md` for anything left unknown, then reconcile.

## Licence / regulator approval expiring
1. The alert fires ahead of expiry. Compliance obtains the renewed document and enters it (two-person change).
2. If an approval lapses, the policy engine denies the corridor by default. Do not work around it.
