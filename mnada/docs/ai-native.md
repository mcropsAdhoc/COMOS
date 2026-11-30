# AI-native components

**Rule that governs all of it (plan §9):** AI may only add review flags. It cannot approve, release, hold, pay, post to the ledger or close an exception, and every output keeps its inputs and reasons. This is enforced structurally: the advisory code has no import that could act, and `insights.guard.test.ts` fails the build if one appears. No language model is connected; where one could help, it sits behind an interface, sees only text with no names or account numbers, and can only rephrase.

## What was built, against which problem
These are hypotheses about cross-border B2B pain points, **not verified claims about any competitor**. No competitor was studied or measured here. Each one is meant to be tested in the pilot against the measures in plan §12.

| Pain point (hypothesis) | Component | What it does | How to know it works |
|---|---|---|---|
| "Where is my money?" Opaque status and support tickets | **Payment explainer** (`explainPayment`, `GET /v1/payments/:id/explain`, "In plain words" on the payment page) | Says where a payment is, why, who has to act, and about how long it takes. Never shows a customer why a payment is held. An unknown payout reads "not failed; we will not send it again" | Fewer "where is it" contacts per payment; time to first understanding |
| Compliance friction: blanket holds, slow manual review, no explanation | **Transaction monitoring** (`scoreMonitoring`, worker job) | Scores each payment against what the same business usually does (velocity, just-under-limit structuring, outlier amount, dormant-then-active, new recipient with a large share). Above the threshold it puts the payment in the review queue. It does **not** hold it | Review precision (share of flags a reviewer agrees with); share of payments needing manual work; no rise in missed cases |
| Manual reconciliation and exception handling | **Exception triage** (`triageExceptions`, `GET /v1/ops/insights/exceptions`, Insights page) | Ranks the open queue (money first, then age), names the runbook, and quotes the closest earlier case and what was decided, as a suggestion | Time to close; the share of suggestions a reviewer accepts |
| Pre-funding and liquidity surprises; low offset | **Flow forecast and liquidity advice** (`forecastFlows`, `GET /v1/ops/insights/forecast`) | Forecasts tomorrow's flow in each direction, the expected offset and what must cross the border, and says how accurate the method has been on past days. It refuses to forecast with under 14 days of history | The stated error against reality; pool breaches avoided; pre-funding needed |

## What "AI-native" means here, honestly
Today these are rules, robust statistics (median and deviation from the median), TF-IDF similarity and exponential smoothing: small, inspectable methods chosen because every output can be explained to a reviewer and an auditor. They are not a language model and not a trained neural model. The seam for a language model exists (`AdvisoryModel`, with a mock) so rephrasing or summarising can be added later without changing what is stored or decided. Whether a heavier model beats these methods on real data is a pilot question.

## Added in M20: invoice checks and a way to measure the flags
- **Invoice capture:** a payment can carry an optional invoice number and amount, fixed at creation. Two rules use them: **reused invoice** (the same number, however typed, already on an earlier payment that was not rejected, expired or refunded) and **invoice mismatch** (the payment differs from its invoice by more than 1%). Both only flag; neither blocks. What a payment says it pays is not changeable after creation.
- **Feedback:** a reviewer marks a flag "useful" or "not useful" with a reason. Verdicts are append-only and audited; the latest one counts.
- **Audit sample:** a small random share (default 2%) of payments that were NOT flagged is also queued for a quick look. Verdicts only ever exist for payments someone reviewed, so without this sample a miss is invisible. The sample is chosen by a hash of the payment id, so it is repeatable.
- **Quality report** (`GET /v1/ops/insights/quality`, shown on the Insights page): share of flags reviewers found useful, per signal, with an interval that is wide on a small sample; an estimate of the miss rate from the audit sample; and a **suggested** review threshold. With fewer than 20 verdicts it shows no number at all. A person changes the threshold (`MONITOR_REVIEW_AT`) on the deployment; nothing tunes itself.

## Deliberately not built, and why
- **Any model that approves, clears or releases**: forbidden by the plan.
- **A free-text assistant that can act**: it could not be given the power to act without breaking the rule above.

## Risks to watch (also in the threat model)
Automation bias (reviewers trusting a score), flag fatigue (too many flags), data leakage to a model (guarded by `assertNoPersonalData`, not a substitute for a data-protection review), and a forecast that looks precise when it is not (the stated error is shown next to every forecast).
