# Rehearsal: unknown payout, 2026-11-30

Run by: automated rehearsal (`npm run rehearse`) against simulated partners. A person must still rehearse this with the team and real contacts in staging, and record it here.

## Situation A: the partner never received the payout request

1. The payout got no answer from the partner. The payment is in PAYOUT_UNKNOWN. Nothing was retried.
2. After 6 minutes the alert `payout_unknown` opened (warning) and one notification was sent, pointing at docs/runbooks/unknown-payout.md.
3. The console shows the payout transfer (pending, no partner reference, a count of how many times we asked) and the open exception `payout_unknown`.
4. The system keeps asking the partner for the status by our key. It does not send the payout again (calls to the partner: unchanged).
5. The operator asks the partner and checks its statement: no payout exists for this payment. (Simulated here by reading the partner statement.)
6. Safeguards: a customer cannot declare it, compliance cannot, and operations cannot without written evidence (10+ characters).
7. Operations declare the payout failed, with the evidence reference. The partner was asked again first and still said it had not paid.
8. The refund is sent to the collecting partner (same key if retried) and completes. The payment is REFUNDED.
9. The customer sees "Refunded". They never saw the staff reason or the partner reference.
10. The alert clears and a "resolved" notification is sent. The audit trail holds who declared it, when, and the evidence.
11. Integrity check after the incident: passed (16 checks). The customer's money went back exactly once.

## Situation B: the partner paid but we lost its answer

1. The partner executed the payout but its answer was lost. The system asked the partner by our key and learned it was paid. No human action was needed.
2. The partner was asked to pay once and paid once.
3. Safeguard: if an operator wrongly tries to declare it failed, it is refused (it is not in an unknown state).
4. The partner’s late webhook changes nothing.

## Situation C: the partner reports paying a different amount

1. The partner reports paying an amount that differs from what we asked. The payment stays PAYOUT_UNKNOWN and an exception `payout_amount_mismatch` is raised.
2. Safeguard: declaring it failed is REFUSED ("money has moved"), because refunding the customer now would lose that money.
3. Nothing is posted to the ledger. The next step belongs to operations and compliance with the partner: see the runbook, "the amount differs".
