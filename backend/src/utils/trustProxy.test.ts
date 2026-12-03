import { describe, expect, test } from 'bun:test';
import { createTrustProxy } from './trustProxy.ts';

describe('createTrustProxy', () => {
  const trust = createTrustProxy(['100.64.0.0/10', 'fd00::/8']);

  test('trusts the immediate peer inside a CIDR', () => {
    expect(trust('100.64.3.4', 0)).toBe(true);
    expect(trust('::ffff:100.100.1.1', 0)).toBe(true);
    expect(trust('fd12::1', 0)).toBe(true);
  });

  test('never trusts further hops or outside addresses', () => {
    expect(trust('100.64.3.4', 1)).toBe(false);
    expect(trust('8.8.8.8', 0)).toBe(false);
    expect(trust('2001:db8::1', 0)).toBe(false);
    expect(trust('not-an-ip', 0)).toBe(false);
  });

  test('empty list trusts nothing', () => {
    expect(createTrustProxy([])('127.0.0.1', 0)).toBe(false);
  });

  test('rejects malformed CIDRs at boot', () => {
    expect(() => createTrustProxy(['10.0.0.0/33'])).toThrow();
    expect(() => createTrustProxy(['example.com/8'])).toThrow();
  });
});
