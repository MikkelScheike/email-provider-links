import { isSafeHttpsLoginUrl } from '../src/providers';

describe('isSafeHttpsLoginUrl', () => {
  test('accepts the shipped https login URLs', () => {
    expect(isSafeHttpsLoginUrl('https://mail.google.com/mail/')).toBe(true);
  });

  test('rejects non-https URLs, credentials, and local addresses', () => {
    expect(isSafeHttpsLoginUrl('http://mail.google.com/mail/')).toBe(false);
    expect(isSafeHttpsLoginUrl('https://user:pass@mail.google.com/mail/')).toBe(false);
    expect(isSafeHttpsLoginUrl('https://127.0.0.1/mail')).toBe(false);
    expect(isSafeHttpsLoginUrl('https://[::1]/mail')).toBe(false);
    expect(isSafeHttpsLoginUrl('https://localhost/mail')).toBe(false);
    expect(isSafeHttpsLoginUrl('javascript:alert(1)')).toBe(false);
  });
});
