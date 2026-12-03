/** Upstream that produced a number. Only 'coingecko' entries may be attributed to Coingecko. */
export type DataSource = 'coingecko' | 'jupiter' | 'offerbook';

export interface Provenance {
  source: DataSource;
  /** Absolute URL without query string and without any key. */
  endpoint: string;
  params: Record<string, string>;
  /** sha256 of the canonical JSON body. */
  sha256: string;
  fetchedAt: string;
}

const provKey = (p: Provenance): string => `${p.source}|${p.endpoint}|${JSON.stringify(p.params)}|${p.sha256}`;

/** Dedupes the endpoints behind a computed result (X-ray view). */
export class ProvenanceCollector {
  private readonly items = new Map<string, Provenance>();

  add(...ps: (Provenance | Provenance[] | null | undefined)[]): this {
    for (const p of ps.flat()) if (p) this.items.set(provKey(p), p);
    return this;
  }

  list(): Provenance[] {
    return [...this.items.values()];
  }

  bySource(source: DataSource): Provenance[] {
    return this.list().filter((p) => p.source === source);
  }
}
