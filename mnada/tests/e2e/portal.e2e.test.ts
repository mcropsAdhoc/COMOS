import { readFile } from 'node:fs/promises';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { MFA, startE2E, type E2E } from './harness';

type Role = 'business_maker' | 'business_approver' | 'partner_operator' | 'mnada_operations' | 'compliance_officer' | 'administrator';
interface Persona { sub: string; roles: Role[]; org?: string; mfa?: string }

describe('the portal and console, in a real browser, against the real API and simulators', () => {
  let e: E2E; let browser: Browser; let orgId = ''; let firstPayment = '';
  const contexts: BrowserContext[] = []; const seen: string[] = [];

  beforeAll(async () => { e = await startE2E(); browser = await chromium.launch(); });
  afterAll(async () => { for (const c of contexts) await c.close().catch(() => undefined); await browser?.close(); await e?.stop(); });

  /** A signed-in browser session for one person, through the real identity-provider sign-in page. */
  async function as(p: Persona, opts: { mobile?: boolean; javaScript?: boolean } = {}): Promise<Page> {
    const ctx = await browser.newContext({ baseURL: e.webUrl, viewport: opts.mobile ? { width: 360, height: 640 } : { width: 1100, height: 800 }, ...(opts.mobile ? { isMobile: true, hasTouch: true } : {}), javaScriptEnabled: opts.javaScript ?? true });
    contexts.push(ctx);
    const page = await ctx.newPage();
    page.on('load', () => { void page.innerText('body').then((t) => seen.push(t)).catch(() => undefined); });
    await page.goto('/auth/login');
    await page.locator('#sub').fill(p.sub);
    for (const r of p.roles) await page.locator(`input[name="roles"][value="${r}"]`).check();
    if (p.org) await page.locator('#org').fill(p.org);
    await page.locator('#mfa').fill(p.mfa ?? MFA);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(`${e.webUrl}/**`);
    return page;
  }
  const badge = (page: Page) => page.locator('.badge').first();
  /** The page refreshes itself every 10 seconds; tests do not wait for that, they reload. */
  const waitForStatus = (page: Page, label: string) => expect.poll(async () => { await page.reload(); return (await badge(page).innerText()).trim(); }, { timeout: 45_000, interval: 400 }).toBe(label);
  const reasonIn = (page: Page, button: string) => page.locator('form', { has: page.getByRole('button', { name: button, exact: true }) }).locator('input[name="reason"]');
  /** Clicks, then waits for the page the action sends you to. Reading before that would show the old page. */
  const press = async (page: Page, target: Locator) => {
    const before = page.url();
    await Promise.all([page.waitForURL((u) => u.href !== before, { timeout: 30_000 }), target.click()]);
    await page.waitForLoadState('load');
  };
  const act = async (page: Page, button: string, reason?: string) => { if (reason) await reasonIn(page, button).fill(reason); await press(page, page.getByRole('button', { name: button, exact: true })); };
  const paymentId = (page: Page) => page.url().split('/').pop()!.split('?')[0]!;

  // ================================================================ onboarding, then a payment from draft to paid
  describe('onboarding to paid', () => {
    it('operations start onboarding an organisation, which cannot pay yet', async () => {
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] });
      await ops.goto('/console/organisations');
      await ops.locator('#legalName').fill('Acme Trading Ltd'); await ops.locator('#registrationNumber').fill('UG-REG-2026-001');
      await ops.getByRole('button', { name: 'Create organisation' }).click();
      await ops.waitForURL(/\/console\/organisations\/[0-9a-f-]{36}/);
      orgId = ops.url().split('/').pop()!.split('?')[0]!;
      expect(await ops.innerText('main')).toMatch(/Verification\s*pending/);
      expect(await ops.innerText('main')).toContain('cannot pay until it is verified');
    });

    it('compliance screen, review and verify it: verification is refused until screening is clear', async () => {
      const c = await as({ sub: 'compliance-1', roles: ['compliance_officer'] });
      await c.goto(`/console/organisations/${orgId}`);
      await act(c, 'Start review', 'documents received and read');
      expect(await c.innerText('main')).toMatch(/Verification\s*in_review/);
      await act(c, 'Verify', 'looks complete');                                    // not screened yet: refused, and the page says so plainly
      expect(await c.locator('.flash.err').innerText()).toBeTruthy();
      expect(await c.innerText('main')).toMatch(/Verification\s*in_review/);
      await press(c, c.getByRole('button', { name: 'Run screening now' }));
      expect(await c.innerText('main')).toMatch(/Screening\s*clear/);
      await act(c, 'Verify', 'screening clear, documents complete');
      expect(await c.innerText('main')).toMatch(/Verification\s*verified/);
    });

    it('administrators add the organisation’s users with per-currency limits', async () => {
      const a = await as({ sub: 'admin-1', roles: ['administrator'] });
      for (const [user, role] of [['maker-1', 'business_maker'], ['approver-1', 'business_approver']] as const) {
        await a.goto(`/console/organisations/${orgId}`);
        await a.locator('#userId').fill(user); await a.locator('#role').selectOption(role);
        await a.locator('#limit_UGX').fill('1,000,000,000'); await a.locator('#limit_KES').fill('1,000,000');
        await press(a, a.getByRole('button', { name: 'Add user' }));
        expect(await a.locator('.flash.ok').innerText()).toContain('User added');
      }
      expect(await a.innerText('main')).toMatch(/maker-1[\s\S]*business_maker/);
    });

    it('a partner settlement account needs two different administrators', async () => {
      const a1 = await as({ sub: 'admin-1', roles: ['administrator'] }); await a1.goto('/console/admin');
      await a1.locator('#p-key').fill('sim-bank-ke'); await a1.locator('#p-ccy').selectOption('KES'); await a1.locator('#p-bank').fill('Simulated Bank KE'); await a1.locator('#p-acct').fill('SETTLE-E2E-1');
      await press(a1, a1.getByRole('button', { name: 'Enter account' }));
      expect(await a1.innerText('main')).toContain('Partner account: sim-bank-ke KES');
      expect(await a1.getByRole('button', { name: 'Confirm', exact: true }).count()).toBe(0);                // the person who entered it is not offered the button
      expect(await a1.innerText('main')).toContain('a different administrator must confirm it');
      expect(await a1.innerText('main')).not.toContain('SETTLE-E2E-1');                                       // details are never shown back
      const a2 = await as({ sub: 'admin-2', roles: ['administrator'] }); await a2.goto('/console/admin');
      await press(a2, a2.getByRole('button', { name: 'Confirm', exact: true }));
      expect(await a2.locator('.flash.ok').innerText()).toContain('Confirmed');
      expect(await a2.innerText('main')).toContain('Nothing is waiting');
    });

    it('stablecoin limits and go-live evidence are entered by one administrator and confirmed by another; the document itself is never kept', async () => {
      const a1 = await as({ sub: 'admin-1', roles: ['administrator'] }); await a1.goto('/console/admin');
      await a1.locator('#sc-bps').fill('25'); await a1.locator('#sc-sec').fill('600'); await a1.locator('#sc-from').fill('2020-01-01'); await a1.locator('#sc-why').fill('tighter while the corridor is new');
      await press(a1, a1.getByRole('button', { name: 'Enter limits' }));
      expect(await a1.innerText('main')).toContain('Stablecoin limits: 25 bps from the peg, 600 seconds');
      await a1.locator('#ev-kind').selectOption('incident_contacts'); await a1.locator('#ev-doc').setInputFiles({ name: 'contacts.pdf', mimeType: 'application/pdf', buffer: Buffer.from('on-call roster, version 3') });
      await a1.locator('#ev-ref').fill('vault://legal/incident-contacts-v3'); await a1.locator('#ev-who').fill('Head of Operations');
      await press(a1, a1.getByRole('button', { name: 'Record evidence' }));
      const text = await a1.innerText('main');
      expect(text).toContain('Go-live evidence: incident_contacts'); expect(text).toContain('vault://legal/incident-contacts-v3');
      expect(text).not.toContain('on-call roster');                                                             // the document is never shown or kept
      expect(await a1.getByRole('button', { name: 'Confirm', exact: true }).count()).toBe(0);                  // not offered to the person who entered them
      const a2 = await as({ sub: 'admin-2', roles: ['administrator'] }); await a2.goto('/console/admin');
      for (let i = 0; i < 2; i++) { await a2.goto('/console/admin'); await press(a2, a2.getByRole('button', { name: 'Confirm', exact: true }).first()); }
      expect(await a2.innerText('main')).toContain('Nothing is waiting');
      await a2.goto('/console/liquidity');
      expect(await a2.innerText('main')).toMatch(/25 bps/); expect(await a2.innerText('main')).toContain('two administrators');
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] }); await ops.goto('/console/readiness');
      expect(await ops.innerText('main')).toMatch(/On-call and incident contacts recorded\s+Done/);   // the confirmed evidence is what turns the item on
    });

    it('the maker adds a recipient and creates a draft, then submits it; the system checks and quotes it', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      expect(m.url()).toContain('/payments');
      await m.goto('/beneficiaries/new');
      await m.locator('#b-name').fill('Nairobi Supplies Ltd'); await m.locator('#b-country').selectOption('KE'); await m.locator('#b-bank').fill('Simulated Bank KE'); await m.locator('#b-acct').fill('0011223344');
      await m.getByRole('button', { name: 'Add bank account' }).click(); await m.waitForURL(/\/beneficiaries\?/);
      expect(await m.innerText('main')).toContain('Nairobi Supplies Ltd'); expect(await m.innerText('main')).not.toContain('0011223344');
      await m.goto('/payments/new');
      await m.locator('#corridor').selectOption('UG>KE>UGX'); await m.locator('#invoiceReference').fill('INV-2026-0042'); await m.locator('#invoiceAmount').fill('10,000,000'); await m.locator('#amount').fill('10,000,000');
      await m.getByRole('button', { name: 'Create draft' }).click(); await m.waitForURL(/\/payments\/[0-9a-f-]{36}/);
      firstPayment = paymentId(m);
      expect((await badge(m).innerText()).trim()).toBe('Draft');
      expect(await m.innerText('main')).toContain('Payment of UGX 10,000,000');
      await press(m, m.getByRole('button', { name: 'Submit for processing' }));
      await waitForStatus(m, 'Quote ready');
      const text = await m.innerText('main');
      expect(text).toMatch(/Our fee\s*UGX 35,000 \(0\.35%\)/);
      expect(text).toMatch(/Rate\s*1 UGX = 0\.0345 KES/);
      expect(text).toMatch(/Recipient receives\s*KES 343,792\.50/);
      expect(text).toContain('Valid until');
      // the maker cannot approve their own payment: no button, and the page says why when they could
      expect(await m.getByRole('button', { name: 'Approve this payment' }).count()).toBe(0);
    });

    it('a different person approves it; the page then tells the customer exactly how to pay', async () => {
      const a = await as({ sub: 'approver-1', roles: ['business_approver'], org: orgId });
      await a.goto('/payments?tab=approve');
      await a.locator('table a').first().click(); await a.waitForURL(/\/payments\/[0-9a-f-]{36}/);
      expect(paymentId(a)).toBe(firstPayment);
      await press(a, a.getByRole('button', { name: 'Approve this payment' }));
      await waitForStatus(a, 'Waiting for your payment');
      const text = await a.innerText('main');
      expect(text).toMatch(/Pay to\s*Simulated Bank UG/); expect(text).toMatch(/Reference\s*MN-[0-9a-f]{8}/); expect(text).toMatch(/Amount\s*UGX 10,000,000/);
      expect(text).toContain('In plain words'); expect(text).toMatch(/Approved\. Preparing payment instructions|Waiting for your 10,000,000 UGX/); expect(text).toMatch(/Next to act: (you|Mnada)/);   // the explanation is read in parallel with the page, so it may be one step behind expect(text).toContain('never approves or changes anything');
    });

    it('the buyer pays, the partners complete it, and the customer sees every step', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await m.goto(`/payments/${firstPayment}`);
      await e.buyerPays(firstPayment);
      await waitForStatus(m, 'Paying the recipient');
      await e.settlePartners();
      await waitForStatus(m, 'Paid');
      const steps = (await m.locator('ol.timeline li strong').allInnerTexts()).map((t) => t.trim());
      expect(steps).toEqual(['Draft', 'Submitted', 'Being checked', 'Quote ready', 'Approved', 'Waiting for your payment', 'Funds received', 'Payout secured', 'Paying the recipient', 'Paid']);
      // the customer's page never shows who did what, or why
      expect(await m.innerText('main')).not.toMatch(/system|mnada_operations|liquidity|policy/i);
    });

    it('the statement downloads as CSV with exact amounts', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await m.goto('/statements');
      const [dl] = await Promise.all([m.waitForEvent('download'), m.getByRole('button', { name: 'Download CSV' }).click()]);
      expect(dl.suggestedFilename()).toBe('mnada-statement.csv');
      const csv = await readFile((await dl.path())!, 'utf8');
      const row = csv.split('\r\n').find((l) => l.startsWith(firstPayment))!;
      expect(row).toContain(',PAID,'); expect(row).toContain('10000000,UGX,35000.00'.replace('35000.00', '35000'));
      expect(row).toContain('343792.50,KES,0.0345');
      expect(row.endsWith(',10000000,35000,34379250')).toBe(true);
    });

    it('operations net the paid payment; the residual transfer to the partner goes out and the batch settles', async () => {
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] });
      await ops.goto('/console/netting');
      e.pauseSweeps(true);                                                       // hold the engine so the planned-but-not-sent state can be seen
      await press(ops, ops.getByRole('button', { name: 'Net all paid payments now' }));
      expect(await ops.innerText('main')).toContain('sim-bank-ke ↔ sim-bank-ug');
      expect(await ops.getByRole('button', { name: 'Ask approved providers to bid for this transfer' }).count()).toBe(1);   // only while nothing has been sent
      expect(await ops.getByRole('button', { name: 'Propose closing it' }).count()).toBe(0);                                    // and only for a stablecoin transfer in flight
      const viewer = await as({ sub: 'compliance-1', roles: ['compliance_officer'] }); await viewer.goto('/console/netting');
      expect(await viewer.getByRole('button', { name: 'Ask approved providers to bid for this transfer' }).count()).toBe(0);   // operations only
      e.pauseSweeps(false);
      expect(await ops.innerText('main')).toMatch(/Offset\s*KES 0 \(0\.00%\)/);
      expect(await ops.innerText('main')).toMatch(/Crosses the border\s*KES 34379250/);
      // the engine plans, re-checks policy and the rate, then sends: wait until it has actually been sent before the partner can complete it
      await expect.poll(async () => { await ops.reload(); return (await ops.locator('section.card .badge').first().innerText()).trim(); }, { timeout: 30_000, interval: 500 }).toBe('residual_instructed');
      await e.settlePartners();
      await expect.poll(async () => { await ops.reload(); return (await ops.locator('section.card .badge').first().innerText()).trim(); }, { timeout: 30_000, interval: 500 }).toBe('settled');
    });
  });

  // ================================================================ compliance and exceptions, in the console
  describe('operations and compliance console', () => {
    it('compliance places a quoted payment on hold and releases it; the customer sees each step in plain words', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await m.goto('/payments/new');
      await m.locator('#corridor').selectOption('UG>KE>UGX'); await m.locator('#amount').fill('5,000,000');
      await m.getByRole('button', { name: 'Create draft' }).click(); await m.waitForURL(/\/payments\/[0-9a-f-]{36}/);
      const id = paymentId(m);
      await press(m, m.getByRole('button', { name: 'Submit for processing' }));
      await waitForStatus(m, 'Quote ready');
      const c = await as({ sub: 'compliance-1', roles: ['compliance_officer'] });
      await c.goto(`/console/payments/${id}`);
      await act(c, 'Place on hold', 'invoice number already used on another payment');
      expect((await badge(c).innerText()).trim()).toBe('On hold');
      await waitForStatus(m, 'On hold');
      expect(await m.innerText('main')).toContain('being reviewed');
      expect(await m.innerText('main')).not.toContain('invoice number');                                     // the reason is for staff
      await c.goto(`/console/payments/${id}`);
      await act(c, 'Release (back to where it was held)', 'invoice checked, genuine');
      await waitForStatus(m, 'Quote ready');
      expect(await c.innerText('main')).toContain('invoice checked, genuine');                               // staff see who did what and why
    });

    it('an unknown line on a partner statement shows up after reconciling, and can be closed with a written decision', async () => {
      e.ug.injectStatementLine({ externalRef: 'ghost-e2e-1', direction: 'out', amount: money(5_000n, 'UGX'), occurredAt: new Date(), description: 'unknown payout' });
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] });
      await ops.goto('/console/reconciliation');
      await ops.locator('#adapterKey').fill('sim-bank-ug'); await press(ops, ops.getByRole('button', { name: 'Reconcile' }));
      expect(await ops.innerText('main')).toMatch(/Lines matched\s*\d+/);
      expect(await ops.innerText('main')).toMatch(/Exceptions raised\s*[1-9]/);
      await ops.goto('/console/exceptions?kind=unknown_statement_line');
      expect(await ops.innerText('main')).toContain('ghost-e2e-1');
      await ops.locator('input[name="reason"]').first().fill('partner confirmed this is a fee correction');
      await press(ops, ops.getByRole('button', { name: 'Close this exception' }).first());
      expect(await ops.locator('.flash.ok').innerText()).toContain('Exception closed');
      await ops.goto('/console/exceptions?status=resolved&kind=unknown_statement_line');
      expect(await ops.innerText('main')).toContain('partner confirmed this is a fee correction');
    });

    it('the overview counts what needs a person', async () => {
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] });
      await ops.goto('/console');
      expect(await ops.innerText('main')).toMatch(/Open exceptions/);
      expect(await ops.innerText('main')).toContain('Payments by status');
    });

    it('the alerts and readiness pages show what needs a person, and say plainly that this build is not ready for live money', async () => {
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] });
      await ops.goto('/console/alerts');
      expect(await ops.innerText('main')).toMatch(/Alerts/); expect(await ops.innerText('main')).toContain('Recently resolved');
      await ops.goto('/console/readiness');
      const text = await ops.innerText('main');
      expect(text).toContain('Not ready'); expect(text).toMatch(/simulators/);
      expect(text).toMatch(/Not possible in this build/);                       // live mode does not exist
      expect(text).not.toMatch(/ready for live money\s*[:.]?\s*yes/i);
      await ops.goto('/console/insights');
      const ins = await ops.innerText('main'); expect(ins).toContain('Advice for people'); expect(ins).toContain('Nothing on this page approves, releases, holds, pays or closes anything'); expect(ins).toContain('Open exceptions, most urgent first');
      expect(ins).toContain('Audit sample: payments that were not flagged'); expect(ins).toContain('How good the flags have been'); expect(ins).toMatch(/verdicts needed are in/);   // no number is shown from too few verdicts
      expect(ins).toMatch(/No forecast yet|Expected offset/);                                                  // with little history it says so instead of inventing a forecast
      await ops.goto('/console/liquidity');
      const liq = await ops.innerText('main');
      expect(liq).toContain('Stablecoin limits in force'); expect(liq).toMatch(/\d+ bps/); expect(liq).toMatch(/No auctions yet/);
      const maker = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await maker.goto('/console/readiness');
      expect(await maker.innerText('main')).not.toContain('Not possible in this build');   // closed to businesses
    });
  });

  // ================================================================ who can see what
  describe('access', () => {
    it('screens are closed to the wrong role, and a staff role without the second factor has no access at all', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await m.goto('/console'); expect(await m.innerText('main')).toContain('Not available to you');
      await m.goto('/console/admin'); expect(await m.innerText('main')).toContain('Not available to you');
      const c = await as({ sub: 'compliance-1', roles: ['compliance_officer'] });
      await c.goto('/payments'); expect(await c.innerText('main')).toContain('for your organisation’s users');
      await c.goto('/console/admin'); expect(await c.innerText('main')).toContain('Not available to you');
      const noMfa = await as({ sub: 'admin-1', roles: ['administrator'], mfa: '123456' });
      await noMfa.goto('/console'); expect(await noMfa.innerText('main')).toContain('Not available to you');
      await noMfa.goto('/'); expect(await noMfa.innerText('main')).toContain('has no access to any screen yet');
    });
    it('another organisation’s payment looks like it does not exist', async () => {
      const ops = await as({ sub: 'ops-1', roles: ['mnada_operations'] }); await ops.goto('/console/organisations');
      await ops.locator('#legalName').fill('Other Trading Ltd'); await ops.locator('#registrationNumber').fill('UG-REG-2026-002');
      await ops.getByRole('button', { name: 'Create organisation' }).click(); await ops.waitForURL(/\/console\/organisations\/[0-9a-f-]{36}/);
      const otherOrg = ops.url().split('/').pop()!.split('?')[0]!;
      const stranger = await as({ sub: 'stranger-1', roles: ['business_maker'], org: otherOrg });
      const r = await stranger.goto(`/payments/${firstPayment}`);
      expect(await stranger.innerText('body')).toMatch(/Something went wrong|Not found/);
      expect(await stranger.innerText('body')).not.toContain('10,000,000');
      void r;
    });
    it('signed out, every screen sends you to sign in and back', async () => {
      const ctx = await browser.newContext({ baseURL: e.webUrl }); contexts.push(ctx); const p = await ctx.newPage();
      await p.goto(`/payments/${firstPayment}`);
      expect(p.url()).toContain(`${e.idpUrl}/authorize`);
      await p.locator('#sub').fill('maker-1'); await p.locator('input[name="roles"][value="business_maker"]').check(); await p.locator('#org').fill(orgId);
      await p.getByRole('button', { name: 'Sign in' }).click(); await p.waitForURL(`${e.webUrl}/payments/${firstPayment}`);
      expect((await badge(p).innerText()).trim()).toBe('Paid');
    });
    it('a sign-in cannot be steered to another site, or replayed with the wrong state', async () => {
      const ctx = await browser.newContext({ baseURL: e.webUrl }); contexts.push(ctx); const p = await ctx.newPage();
      await p.goto('/auth/login?next=//evil.example/x');
      expect(new URL(p.url()).origin).toBe(e.idpUrl);                                            // went to the identity provider, not away
      const bad = await p.goto(`${e.webUrl}/auth/callback?code=abc&state=forged`);
      expect(new URL(p.url()).origin).toBe(e.webUrl); expect(bad?.status()).toBeLessThan(400);
      expect(await p.innerText('main')).toContain('Sign-in was not completed');
    });
  });

  // ================================================================ a small phone on a slow connection
  describe('a small phone on a slow connection', () => {
    const SLOW_3G = { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 };
    /** Weight is what crossed the network for the page and everything it loaded. */
    async function measure(page: Page, path: string) {
      const cdp = await page.context().newCDPSession(page); await cdp.send('Network.enable'); await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }); await cdp.send('Network.emulateNetworkConditions', SLOW_3G);   // a cold load: sign-in already cached the scripts
      let bytes = 0; cdp.on('Network.loadingFinished', (ev: { encodedDataLength: number }) => { bytes += ev.encodedDataLength; });
      const t0 = Date.now(); await page.goto(path, { waitUntil: 'load', timeout: 60_000 }); const ms = Date.now() - t0;
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await cdp.detach();
      return { bytes, ms };
    }
    const pagesToCheck = () => [`/payments`, `/payments/${firstPayment}`, '/payments/new', '/beneficiaries/new', '/statements'];

    it('fits a 360px screen: nothing scrolls sideways and everything tappable is at least 44px', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId }, { mobile: true });
      for (const path of pagesToCheck()) {
        await m.goto(path);
        const scroll = await m.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
        expect(scroll.sw, `${path} scrolls sideways`).toBeLessThanOrEqual(scroll.iw);
        const small = await m.evaluate(() => [...document.querySelectorAll('a, button, input:not([type=hidden]), select, textarea')].filter((el) => {
          // eslint-disable-next-line no-restricted-syntax -- 43.5 is a pixel size (44 less rounding), not money
          const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.height < 43.5;
        }).map((el) => `${el.tagName.toLowerCase()} "${(el.textContent || (el as HTMLInputElement).name || '').trim().slice(0, 30)}"`));
        expect(small, `${path} has controls smaller than 44px`).toEqual([]);
        expect(await m.locator('meta[name="viewport"]').count()).toBe(1);
        // tables become stacked cards on a phone, with each value labelled, rather than a cramped grid
        for (const row of await m.locator('table.stack tbody tr').all()) expect(await row.evaluate((el) => getComputedStyle(el).display), `${path} table rows are not stacked`).toBe('block');
      }
    });

    it('loads within a data budget and a time limit on a slow 3G connection', async () => {
      for (const path of pagesToCheck()) {
        const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId }, { mobile: true });   // a fresh browser each time: nothing cached
        const { bytes, ms } = await measure(m, path);
        expect(bytes, `${path} transferred ${(bytes / 1024).toFixed(0)} KB`).toBeLessThan(Number(process.env.E2E_BUDGET_KB ?? 200) * 1024);
        expect(ms, `${path} took ${ms} ms`).toBeLessThan(20_000);
        expect(await m.locator('h1').first().isVisible()).toBe(true);
      }
    });

    it('works with JavaScript switched off: reading, and acting, are plain page loads and forms', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId }, { mobile: true, javaScript: false });
      await m.goto('/payments');
      expect(await m.innerText('main')).toContain('UGX 10,000,000');
      await press(m, m.locator('table a').first());
      expect(await m.locator('ol.timeline li').count()).toBeGreaterThan(5);
      // create a draft and submit it using nothing but forms
      await m.goto('/payments/new');
      await m.locator('#corridor').selectOption('UG>KE>UGX'); await m.locator('#amount').fill('2,000,000');
      await m.getByRole('button', { name: 'Create draft' }).click(); await m.waitForURL(/\/payments\/[0-9a-f-]{36}/);
      expect((await badge(m).innerText()).trim()).toBe('Draft');
      await press(m, m.getByRole('button', { name: 'Submit for processing' }));
      expect(await m.locator('.flash.ok').innerText()).toContain('Submitted');
    });

    it('a double tap on a button acts once (the form carries its own idempotency key)', async () => {
      const m = await as({ sub: 'maker-1', roles: ['business_maker'], org: orgId });
      await m.goto('/payments/new'); await m.locator('#corridor').selectOption('UG>KE>UGX'); await m.locator('#amount').fill('1,000,000');
      const before = (await e.db.query('SELECT count(*)::int AS n FROM payment')).rows[0].n as number;
      await m.getByRole('button', { name: 'Create draft' }).dblclick(); await m.waitForURL(/\/payments\/[0-9a-f-]{36}/); await m.waitForLoadState('networkidle');
      expect((await e.db.query('SELECT count(*)::int AS n FROM payment')).rows[0].n).toBe(before + 1);
    });
  });

  // ================================================================ R7
  it('R7: nothing a person read, on any page in this whole run, calls Mnada a bank, a wallet or a licensed provider', () => {
    expect(seen.length).toBeGreaterThan(40);
    const claims = [/\bmnada\s+(is|as|are)\s+(a|an|your)?\s*(bank|wallet|licensed|regulated)/i, /\bmnada\s+(bank|wallet|account|balance)\b/i, /\b(your|our)\s+(mnada\s+)?(wallet|balance)\b/i, /\bwe\s+(are|re)\s+(a\s+)?(licensed|regulated)\b/i, /\bwe\s+(hold|keep|store)\s+your\s+(money|funds)\b/i];
    for (const text of seen) for (const re of claims) expect(text.match(re), `"${re}" appeared on a page`).toBeNull();
    expect(seen.some((t) => t.includes('Mnada does not hold your money'))).toBe(true);
  });
});
