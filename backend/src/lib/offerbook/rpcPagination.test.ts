import { afterEach, describe, expect, test } from 'bun:test';
import { ACCOUNT_SIZE } from './layout.ts';
import { fetchProgramAccountsLive, heliusEnabled } from './rpc.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const account = (pubkey: string) => ({ pubkey, account: { data: [Buffer.alloc(ACCOUNT_SIZE.Config).toString('base64'), 'base64'] } });
const page = (accounts: ReturnType<typeof account>[], paginationKey: string | null) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { context: { slot: 100 }, value: { accounts, paginationKey } } }), { status: 200 });

// Only meaningful when HELIUS_API_KEY selects the V2 path
describe.if(heliusEnabled())('Helius getProgramAccountsV2 pagination', () => {
  test('stops on an empty page even if a cursor comes back, and dedupes repeats', async () => {
    const pages = [page([account('A'), account('B')], 'k1'), page([account('B'), account('C')], 'k2'), page([], 'k3')];
    let calls = 0;
    globalThis.fetch = (async () => pages[calls++] ?? page([], 'loop')) as unknown as typeof fetch;
    const r = await fetchProgramAccountsLive('Config');
    expect(calls).toBe(3);
    expect(r.accounts.map((a) => a.pubkey)).toEqual(['A', 'B', 'C']);
    expect(r.slot).toBe(100n);
  });

  test('stops on a null cursor', async () => {
    let calls = 0;
    globalThis.fetch = (async () => (calls++, page([account('A')], null))) as unknown as typeof fetch;
    const r = await fetchProgramAccountsLive('Config');
    expect(calls).toBe(1);
    expect(r.accounts).toHaveLength(1);
  });

  test('a cursor that never ends fails instead of looping', async () => {
    let n = 0;
    globalThis.fetch = (async () => page([account(`P${n++}`)], 'again')) as unknown as typeof fetch;
    await expect(fetchProgramAccountsLive('Config')).rejects.toThrow('more than 100 pages');
  });
});
