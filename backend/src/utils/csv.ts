import type { FastifyReply } from 'fastify';

// OWASP CSV Injection: formula triggers, control chars and their full-width forms
const FORMULA_START = /^[=+\-@\t\r\n＝＋－＠]/;

export type CsvCell = string | number | boolean | null | undefined;

/** One RFC 4180 field: text that could start a formula gets a leading quote; finite numbers we emit stay numeric. */
export const csvCell = (v: CsvCell): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const text = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n;]/.test(text) || text !== v ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = (header: string[], rows: CsvCell[][]): string =>
  [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

/** Safe download filename: letters, digits, dot, dash and underscore only. */
export const sendCsv = (reply: FastifyReply, filename: string, body: string): FastifyReply =>
  reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`)
    .header('x-content-type-options', 'nosniff')
    .send(body);
