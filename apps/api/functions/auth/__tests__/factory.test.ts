/**
 * buildDeps switches: LOCAL_DEV_OTP gives the fixed code + no-op SMS (never in
 * production); without DATABASE_URL the audit writer stays the not-wired stub.
 */
import { describe, it, expect } from 'vitest';
import { buildDeps, isLocalDevOtp, LOCAL_DEV_OTP_CODE } from '../factory';
describe('LOCAL_DEV_OTP', () => {
  it('is off by default and for any value other than 1', () => {
    expect(isLocalDevOtp({})).toBe(false);
    expect(isLocalDevOtp({ LOCAL_DEV_OTP: 'true' })).toBe(false);
    expect(buildDeps({}).ids.otpCode()).toMatch(/^\d{6}$/);
  });
  it('is ignored when NODE_ENV=production', () => {
    expect(isLocalDevOtp({ LOCAL_DEV_OTP: '1', NODE_ENV: 'production' })).toBe(false);
  });
  it('uses the fixed code and a no-op SMS gateway when LOCAL_DEV_OTP=1', async () => {
    const deps = buildDeps({ LOCAL_DEV_OTP: '1' });
    expect(deps.ids.otpCode()).toBe(LOCAL_DEV_OTP_CODE);
    await expect(deps.sms.send({ to: '+919999900001', message: 'x' })).resolves.toBeUndefined();
  });
});
