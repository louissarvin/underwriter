// Spawned by src/utils/errorHandler.test.ts with a chosen NODE_ENV; prints the error bodies the client would see
import { buildApp } from '../src/app.ts';
import { FixtureMissingError } from '../src/lib/coingecko/fixtures.ts';
import { handleError } from '../src/utils/errorHandler.ts';

const app = buildApp();
app.get('/__probe/fixture', async (_req, reply) =>
  handleError(reply, 503, 'No recorded data for this request', 'FIXTURE_MISSING', new FixtureMissingError('coingecko:/onchain/secret-path?x=1'))
);
app.get('/__probe/throw', async () => {
  throw new Error('relation "User" does not exist at db.internal:5432');
});
await app.ready();
const out: unknown[] = [];
for (const url of ['/__probe/fixture', '/__probe/throw']) out.push((await app.inject({ method: 'GET', url })).json());
await app.close();
console.log(JSON.stringify(out));
process.exit(0);
