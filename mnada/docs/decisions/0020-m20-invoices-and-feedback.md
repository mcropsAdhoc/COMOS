# 0020: M20, invoice checks and a feedback loop for the advisory flags

M19 left two things open: the plan's invoice reuse and mismatch checks (no invoice on a payment), and any measure of whether the flags were any good.

## Built
- Optional invoice reference and amount on a payment (migration 0015), fixed at creation by a trigger; portal fields; API fields. Two monitoring rules (reused invoice, invoice mismatch). They flag; they never block.
- `insight_feedback` (append-only): a reviewer's verdict and note on a flag or an audit-sample payment; latest verdict counts, earlier ones stay.
- An audit sample of unflagged payments (`MONITOR_SAMPLE_BPS`, default 2%), chosen by a hash of the payment id, so what the flags miss can be estimated.
- A quality report: precision overall and per signal with an interval, an estimated miss rate from the sample, and a suggested threshold. Nothing is shown from fewer than 20 verdicts. The threshold (`MONITOR_REVIEW_AT`) is changed by a person on the deployment.

## Limits and honest notes
- Precision is measured only on payments someone reviewed. The miss rate rests on the sample, and with a 2% sample it needs many payments before it is meaningful.
- A reviewer who only ever sees flags may rubber-stamp them (automation bias). The audit sample is shown to reviewers in the same screen to make them look at ordinary payments too.
- The invoice number is typed by the customer and is not checked against any document. It catches a repeated number, not a forged invoice.
- Thresholds are still defaults: nothing here has run on real data.
