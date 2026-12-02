import { describe, expect, test } from 'bun:test';
import { buildSecretList, errSerializer, scrubSecrets } from './logger.ts';

describe('log secret scrubbing', () => {
  test('query secrets, URL passwords and known values are removed', () => {
    const secrets = buildSecretList(['tg-bot-123456:ABCDEF', 'short']);
    expect(scrubSecrets('GET https://mainnet.helius-rpc.com/?api-key=abc-123&x=1', secrets)).toBe('GET https://mainnet.helius-rpc.com/?api-key=[redacted]&x=1');
    expect(scrubSecrets('postgresql://u:hunter2@db:5432/x', secrets)).toBe('postgresql://u:[redacted]@db:5432/x');
    expect(scrubSecrets('https://api.telegram.org/bottg-bot-123456:ABCDEF/sendMessage', secrets)).toBe('https://api.telegram.org/bot[redacted]/sendMessage');
    expect(scrubSecrets('mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', secrets)).toBe('mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263');
  });

  test('err serializer scrubs enumerable path and nested cause', () => {
    // Shape of a Bun fetch network error: the full URL sits in an enumerable `path`
    const cause = Object.assign(new Error('connect failed'), { path: 'https://rpc.example/?api-key=SECRETKEY' });
    const err = Object.assign(new Error('rpc failed', { cause }), { path: 'https://rpc.example/?apiKey=OTHERKEY' });
    const out = JSON.stringify(errSerializer(err));
    expect(out).not.toContain('SECRETKEY');
    expect(out).not.toContain('OTHERKEY');
    expect(out).toContain('[redacted]');
  });
});
