# 0007 — M5 portal and operations console

Date: 2026-11-29. Status: accepted.

## What was built
A Next.js (App Router) portal in `apps/web`: a business portal (payments, new payment, recipients, statements with CSV) and a console
(overview, payments, exceptions, organisations and onboarding, netting, reconciliation, two-person administration). It is
server-rendered with plain HTML forms and server actions, so **every screen works with JavaScript switched off**; this is the main
answer to "usable on a small phone over a slow connection". It is exercised by a real browser against the real API, database and simulators
(`npm run e2e`, `tests/e2e`).

## Sign-in
- **A real OpenID Connect authorization-code flow with PKCE (S256)**, written against the standard, not against the development provider.
  The browser never holds a token the page can read: the access token sits in an `httpOnly`, `SameSite=Lax` cookie. State is checked on
  return; the post-login redirect is restricted to same-site paths; the identity provider is the only place a password or second factor is typed.
- **`apps/api/src/dev-idp.ts`** is a minimal OIDC provider for development and tests only. It accepts any user, refuses to start outside
  `MNADA_MODE=simulator` (R8), and stands in for the second factor with a fixed code. A privileged role without that factor arrives with
  no `mfa` in `amr`, and the API then ignores the role. The portal mirrors that rule, so a staff user without the second factor sees "no access"
  rather than a crash.
- **Not done:** talking to a *real* identity provider. The client uses only discovery-free, standard endpoints (authorize, token) and is
  configured by `OIDC_ISSUER_PUBLIC`/`OIDC_ISSUER_INTERNAL`/`OIDC_CLIENT_ID`, but it has been proven only against the development provider.
  It needs a trial against the chosen provider (founder decision pending) and token refresh (sessions end when the 15-minute token does).
  The portal reads roles from the token only to choose screens; the API decides access on every call.

## Design choices
- **No client-side state, no money in JavaScript floats.** Amounts are typed as text, converted to integer minor units on the server with the
  shared currency table, sent as strings, and displayed from exact decimal text.
- **Double taps act once**: every form carries a fresh idempotency key generated when the page renders.
- **Customers and staff see different histories.** Customers see states and times; staff see who acted (by role) and why. Compliance reasons
  never reach the customer's page (tested).
- **Plain language, and what happens next**, for every status (`lib/format.ts`). In-progress pages refresh themselves every 10 seconds with a
  meta refresh (no script).
- **R7** is enforced two ways: a source scan of every screen's text (`apps/web/src/copy.test.ts`), and a scan of the text of every page the browser
  test visits. The footer on every page says Mnada does not hold the money and that partners receive and pay out.
- **Data budget.** The browser test fails a page that transfers more than 200 KB cold on slow 3G or takes more than 20 s to load; controls under 44 px
  or any sideways scroll at 360 px wide also fail.

## API additions for the screens
`/v1/me`, `/v1/beneficiaries` (GET), `/v1/payments` (list), `/v1/payments/:id/events`, `/v1/payments/:id/requote`, CSV statements,
`/v1/ops/summary|payments|organisations|netting-batches`, `/v1/compliance/payments/:id/{hold,release,refund,reject}`,
`/v1/compliance/organisations/:id/{screen,risk-tier}`, `/v1/admin/memberships`, `/v1/admin/pending`. A refused quote is now an API answer
(`quote_refused`, 503 or 422) rather than an internal error. CSV cells that a spreadsheet would run as a formula are neutralised.

## Known gaps
- **Partner operator** has read access to exceptions, payments and netting, and can run reconciliation. Manually confirming a receipt or payout
  is not built: confirmations arrive by signed webhook or by polling, and the operator's job is to resolve what does not match.
- **Documents.** The plan lists invoice upload (`/organisations/{id}/documents`) and invoice-based monitoring (reused or mismatched invoice).
  Neither exists: it needs a `DocumentStore` adapter and a malware-scan decision. The compliance hold in the console is the manual stand-in.
- **No transaction monitoring rules** (velocity, structuring, round-tripping) yet. Plan §9 lists them as configurable; they belong with the
  document work.
- **No per-organisation rate limits** (plan §8).
- **Accessibility** is by construction (semantic HTML, labels, focus, 44 px targets, contrast tokens, dark mode) and checked for layout and tap
  size, but has had no audit with assistive technology.
- **Languages.** English only; Swahili and French are the obvious next ones for the launch region.
- **The e2e run is not part of `npm test`** (it builds the portal and needs a browser). CI runs it as its own job.
- **Docker and Compose for the portal and identity provider are written but have not been run** (no Docker daemon in the build environment). The
  browser test runs the same code outside Docker. Partner simulators are still in-process, so a Compose stack cannot complete a payment end to end;
  a standalone simulator service remains outstanding.
