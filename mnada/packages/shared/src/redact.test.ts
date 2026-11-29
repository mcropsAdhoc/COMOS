import { describe, expect, it } from 'vitest';
import { REDACTED, redact } from './redact.js';

describe('redact', () => {
  it('masks sensitive keys at any depth and leaves the rest', () => {
    const out = redact({ paymentId: 'p1', beneficiary: { account_number: '123', name: 'x' }, list: [{ msisdn: '+256' }] });
    expect(out).toEqual({ paymentId: 'p1', beneficiary: { account_number: REDACTED, name: 'x' }, list: [{ msisdn: REDACTED }] });
  });
});
