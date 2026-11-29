# Mnada reference wire protocol

**This is not any real partner's API.** No partner specification exists in this repository. This is the shape `HttpPartnerAdapter` speaks, so that the adapter's behaviour (signing, idempotency, timeouts, unknown results, exact amounts) can be built and tested before a partner arrives. A partner, or a thin gateway in front of its real API, implements these routes. When a partner supplies its real specification, change the request and response shapes in `packages/adapters/src/http.ts` (or a copy) and run the conformance suite against the partner's sandbox.

## Rules for every call
- HTTPS only. Requests carry `x-mnada-signature` = hex HMAC-SHA256 with the shared secret, of the **body** for POST and of **path plus query** for GET.
- Every response carries `x-mnada-signature` = HMAC of the **response body**. A response with a wrong signature is not believed.
- Every write carries `idempotency-key`. The partner must return the original answer for a repeat and never move money twice.
- Amounts are `{ "amount": "<digits>", "currency": "<ISO 4217>" }`: digit strings in minor units, never numbers.
- Mnada **never retries a write**. A timeout, dropped connection, 5xx, 429 or bad signature is an unknown result, resolved by the status route. A 4xx with `{ "reason" }` is a clear refusal: nothing was done.

## Routes
| Route | Purpose | Answer |
|---|---|---|
| `POST /v1/payouts` | payout, residual transfer (`purpose: "netting_residual"`, with `debit_currency`), stablecoin (`rail`, `token`) or auction (`funding_partner`, `agreed_debit`) | `202 { external_ref }` or `4xx { reason }` |
| `POST /v1/collections` | create a collection | `201/202 { external_ref, instructions? }` |
| `POST /v1/refunds` | refund a collection | `202 { external_ref }` |
| `GET /v1/transfers/status?idempotency_key=&external_ref=` | what happened to that instruction | `200 { state: pending \| succeeded \| failed, amount?, debited?, external_ref?, reason? }` or `404 { state: "not_found" }` |
| `GET /v1/statement?from=&to=` | what the partner did, to the minor unit | `200 { lines: [{ external_ref, idempotency_key?, direction, amount, occurred_at, description }] }` |
| webhook (partner to Mnada) | events | body `{ eventId, type, externalRef, amount?, occurredAt, sequence }`, signed in `x-mnada-signature` |

## Must-haves before any partner can be used
Idempotent writes by our key; status lookup by that key; signed webhooks with stable event ids; statements that agree with status to the minor unit; and, for the stablecoin rail and the auction, the extra behaviours in `conformance.ts`.

## Wiring
The adapter is **not wired into the server**: `MNADA_MODE` may only be `simulator` or `testnet` and the API refuses real adapters until go-live is signed off (R8). Wiring a configured adapter registry in is a deliberate, reviewed change that belongs to the first real integration.
