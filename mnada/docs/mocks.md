# Running the mock network

Everything below is a MOCK. Nothing is real, nothing is a secret, and none of it can be used for go-live (R8).

## Without Docker
```bash
npm run kms-wrap -- mock-1          # prints id:wrapped for FIELD_ENCRYPTION_WRAPPED_KEYS (key service MOCK)
npm run mock-partners               # two pretend partner banks: http://127.0.0.1:4101/_mock/ (Uganda), :4102 (Kenya)
npm run mock-pager                  # http://127.0.0.1:4200/  (needs ALERT_WEBHOOK_SECRET)
```
Start the API and worker with: `FIELD_ENCRYPTION_KMS=simulator`, `FIELD_ENCRYPTION_KEY_ID=mock-1`, `FIELD_ENCRYPTION_WRAPPED_KEYS=<printed value>`, `PARTNER_REGISTRY=http`, `PARTNER_INSECURE_HOSTS=127.0.0.1`, `PARTNER_SECRET_UG=mock-secret-sim-bank-ug`, `PARTNER_SECRET_KE=mock-secret-sim-bank-ke`, `PARTNER_ENDPOINTS=<JSON, see .env.example and docker-compose.yml>`, and `ALERT_WEBHOOK_URL=http://127.0.0.1:4200/` with the same secret as the pager. Give the mock partners `API_URL` so they can push events.

## With Docker
`npm run up` starts all of it (never run in this environment). Then: sign in to the portal as a business user, create a payment, approve it with a second user; open the Uganda mock screen and press **Simulate payment**; the payout completes a few seconds later and the payment turns Paid. Before the first netting, an administrator must enter and a second administrator confirm each partner's settlement account (Administration page).

## What to look at
The wire exchange for each step is in `docs/partners/wire-protocol.md`. The same story with no installation at all is the in-browser simulator, `docs/simulator/index.html`.
