/**
 * Writes backend/openapi.json from the route schemas, for openapi-typescript and other typed clients.
 * Builds the app without listening, workers or database queries: app.ready() then app.swagger().
 * Usage: bun run openapi   (then e.g. npx openapi-typescript openapi.json -o schema.d.ts)
 */
// main-config refuses to load without these; the export never connects to a database or signs anything
process.env.DATABASE_URL ||= 'postgresql://openapi-export@127.0.0.1:1/none';
process.env.JWT_SECRET ||= 'openapi-export-only-not-a-secret-0000000000';
process.env.NODE_ENV ||= 'test';
process.env.WORKERS_ENABLED = '0';

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const OUT = path.resolve(import.meta.dir, '..', 'openapi.json');

const { buildApp } = await import('../src/app.ts');
const app = buildApp();
await app.ready();
const spec = app.swagger() as { paths?: Record<string, unknown> };
await writeFile(OUT, `${JSON.stringify(spec, null, 2)}\n`);
await app.close();
console.log(JSON.stringify({ msg: 'openapi written', file: path.relative(process.cwd(), OUT), paths: Object.keys(spec.paths ?? {}).length }));
process.exit(0);
