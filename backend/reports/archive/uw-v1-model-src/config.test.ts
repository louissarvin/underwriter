import { describe, expect, test } from 'bun:test';
import { canonicalJson, configHash, MODEL_CONFIG, MODEL_VERSION } from './config.ts';

describe('config', () => {
  test('hash is stable, key-order independent and sensitive to values', () => {
    expect(configHash()).toMatch(/^[0-9a-f]{64}$/);
    expect(configHash()).toBe(configHash());
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(configHash({ a: 1, b: 2 })).toBe(configHash({ b: 2, a: 1 }));
    expect(configHash({ ...MODEL_CONFIG, fhs: { ...MODEL_CONFIG.fhs, M: 4001 } })).not.toBe(configHash());
    expect(() => canonicalJson({ a: Infinity })).toThrow();
  });

  test('config is frozen', () => {
    expect(MODEL_CONFIG.version).toBe(MODEL_VERSION);
    expect(Object.isFrozen(MODEL_CONFIG.fhs)).toBe(true);
    expect(() => {
      (MODEL_CONFIG.fhs as { M: number }).M = 1;
    }).toThrow();
  });
});
