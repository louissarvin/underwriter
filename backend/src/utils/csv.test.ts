import { describe, expect, test } from 'bun:test';
import { csvCell, toCsv } from './csv.ts';

describe('csvCell', () => {
  test('formula triggers get a leading quote inside a quoted field', () => {
    expect(csvCell('=1+2')).toBe(`"'=1+2"`);
    expect(csvCell('+SUM(A1)')).toBe(`"'+SUM(A1)"`);
    expect(csvCell('-2+3')).toBe(`"'-2+3"`);
    expect(csvCell('@cmd')).toBe(`"'@cmd"`);
    expect(csvCell('\t=x')).toBe(`"'\t=x"`);
    expect(csvCell('＝1+2')).toBe(`"'＝1+2"`);
  });

  test('OWASP example: embedded quote and separator', () => {
    expect(csvCell('=1+2";=1+2')).toBe(`"'=1+2"";=1+2"`);
  });

  test('plain text, separators and line breaks', () => {
    expect(csvCell('BONK')).toBe('BONK');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });

  test('numbers stay numeric, negatives included; null and non-finite are empty', () => {
    expect(csvCell(-0.05)).toBe('-0.05');
    expect(csvCell(12)).toBe('12');
    expect(csvCell(NaN)).toBe('');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(true)).toBe('true');
  });

  test('toCsv writes a header and CRLF rows', () => {
    expect(toCsv(['a', 'b'], [[1, '=x'], [null, 'y']])).toBe(`a,b\r\n1,"'=x"\r\n,y\r\n`);
  });
});
