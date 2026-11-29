# Runbook: webhooks

**Alerts:** `webhooks_unprocessed`.

- Received but not applied for too long: the worker may be down (`outbox.md`), or an event arrived before its payment reached the expected state (deferred; retried by the sweep). If the payment is stuck, see `stuck-payment.md`.
- Bad signatures are refused with 401 and counted in metrics. A spike means a partner rotated its secret (rotate ours with them, two-person) or someone is probing. Never loosen verification.
- Duplicates are normal and harmless (recognised by event id).
- Never replay a webhook from a screenshot or email; ask the partner to resend, or use `status()`.
