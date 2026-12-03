import { expect, test } from 'bun:test';
import { cleanName, cleanSymbol, tokensInBody } from './recordedSymbols.ts';

test('OHLCV meta names both pool tokens; token data names itself', () => {
  const ohlcv = {
    data: { attributes: { ohlcv_list: [] } },
    meta: { base: { address: 'Base1', symbol: 'CYBERLEEK', name: 'CyberLeek' }, quote: { address: 'So11', symbol: 'SOL', name: 'Wrapped SOL' } },
  };
  expect(tokensInBody(ohlcv)).toEqual([
    ['Base1', { symbol: 'CYBERLEEK', name: 'CyberLeek' }],
    ['So11', { symbol: 'SOL', name: 'Wrapped SOL' }],
  ]);
  expect(tokensInBody({ data: { attributes: { address: 'Tok1', symbol: 'JUP', name: 'Jupiter' } } })).toEqual([['Tok1', { symbol: 'JUP', name: 'Jupiter' }]]);
  expect(tokensInBody({ data: [{ attributes: { address: 'x', symbol: 'y' } }] })).toEqual([]);
  expect(tokensInBody(null)).toEqual([]);
});

test('creator-chosen symbols and names are reduced to a plain subset', () => {
  expect(cleanSymbol('<b>WIF</b>\n')).toBe('bWIFb');
  expect(cleanSymbol('$')).toBe('$');
  expect(cleanSymbol('')).toBeNull();
  expect(cleanName('Dog  wif <script>hat</script>‮')).toBe('Dog wif scripthatscript');
  expect(cleanName(42)).toBeNull();
});
