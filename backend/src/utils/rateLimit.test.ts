import { describe, expect, test } from 'bun:test';
import { clientKey, createRateLimiter } from './rateLimit.ts';

describe('rate limiter keys', () => {
  test('IPv6 collapses to its /64, IPv4 and mapped IPv4 stay exact', () => {
    expect(clientKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8::5')).toBe('2001:db8:0:0::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('10.0.0.1')).toBe('10.0.0.1');
    expect(clientKey('::ffff:10.0.0.1')).toBe('::ffff:10.0.0.1');
  });

  test('rotating addresses inside one /64 shares a bucket', () => {
    const rl = createRateLimiter(2, 60_000, () => 0);
    const hits = ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2::3'].map((ip) => rl.hit(`/r|${clientKey(ip)}`));
    expect(hits).toEqual([0, 0, 60]);
  });
});
