# 0019: M19, AI-native advisory components

Instruction: add AI-native components to the business process that offer above-market value over competitors' pain points.

## Constraint that shaped it
Plan §9: AI may only add review flags; it cannot approve, release or clear anything; every score keeps inputs and reasons. So everything here is advisory, and the guarantee is structural, not a promise (`packages/insights` imports only the shared money types; `insights.guard.test.ts` fails if the advisory code ever contains anything that can act; the application layer may write only `insight` rows and `monitoring_review` exceptions).

## What was built
`packages/insights` (pure, integer arithmetic): monitoring signals, a plain-language payment explainer, exception triage with earlier-case similarity, a flow forecast with a stated backtest error and liquidity advice, and a model seam (`AdvisoryModel`, `NoModel`, a labelled mock, and a personal-data guard). The API layer adds an append-only `insight` table (migration 0014), a monitor job in the worker, four routes, a customer-facing "In plain words" card on the payment page, and an Insights page for staff. Details and the pain-point hypotheses are in `docs/ai-native.md`.

## What this does not claim
"Above-market" is a hypothesis. No competitor was studied or measured. The value of each component must be shown in the pilot against the plan §12 measures. The methods are small and inspectable (rules, robust statistics, TF-IDF, exponential smoothing); no language model is connected. Invoice reuse and mismatch checks need a captured invoice reference, which payments do not yet carry. The forecast refuses to run on fewer than 14 days of history, and nothing was tuned on real data because none exists.

## Open
Thresholds (the review score, the velocity multiple, the structuring band) are defaults to be calibrated on pilot data. The monitor job writes review items but nothing yet measures reviewer agreement; that measure should be added with the pilot.
