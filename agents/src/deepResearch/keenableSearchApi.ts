/** Search-only Keenable v1 adapter, alongside GoogleSearchApi, BingSearchApi and FirecrawlSearchApi.
 * https://docs.keenable.ai/api-reference/search
 * No automatic retries: a lost response may already have consumed credits.
 */
export interface KeenableSearchUsage {
  provider: "keenable";
  operation: "search";
  requestId?: string;
  resultCount: number;
  at: string;
}

export class KeenableSearchApi {
  readonly needsAiModel = false;
  readonly usage: KeenableSearchUsage[] = [];
  constructor(
    private readonly apiKey = process.env.KEENABLE_API_KEY,
    private readonly request: typeof fetch = fetch,
  ) {}

  async search(
    query: string,
    numberOfResults: number,
    options: PsSearchOptions = {},
  ): Promise<PsSearchResultItem[]> {
    return (await this.searchWithUsage(query, numberOfResults, options))
      .results;
  }

  async searchWithUsage(
    query: string,
    numberOfResults: number,
    options: PsSearchOptions = {},
  ) {
    if (!this.apiKey?.trim())
      throw new Error("Missing KEENABLE_API_KEY environment variable");
    if (
      !Number.isInteger(numberOfResults) ||
      numberOfResults < 1 ||
      numberOfResults > 100
    )
      throw new Error("Keenable search requires 1–100 results");
    const date = (value: string) => {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      )
        throw new Error("Search dates must use valid YYYY-MM-DD dates");
      return value;
    };
    const publishedAfter = options.after ? date(options.after) : undefined;
    const publishedBefore = options.before ? date(options.before) : undefined;
    if (!query.trim() || query.length > 500)
      throw new Error("Keenable query must contain 1–500 characters");

    const usage: KeenableSearchUsage = {
      provider: "keenable",
      operation: "search",
      resultCount: 0,
      at: new Date().toISOString(),
    };
    this.usage.push(usage);

    try {
      const response = await this.request("https://api.keenable.ai/v1/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          query,
          max_results: numberOfResults,
          disable_cards: true,
          ...(publishedAfter ? { published_after: publishedAfter } : {}),
          ...(publishedBefore ? { published_before: publishedBefore } : {}),
        }),
      });
      const reqId = response.headers?.get?.("x-request-id");
      if (reqId) usage.requestId = reqId;
      if (!response.ok)
        throw new Error(`Keenable search failed (HTTP ${response.status})`);
      if (!response.body)
        throw new Error("Keenable returned no response body");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 2 * 1024 * 1024)
            throw new Error("Keenable search response exceeds 2 MiB");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        request_id?: unknown;
        results?: {
          url?: unknown;
          title?: unknown;
          snippet?: unknown;
          published_at?: unknown;
        }[];
      };
      if (typeof payload.request_id === "string")
        usage.requestId = payload.request_id;
      if (!Array.isArray(payload.results))
        throw new Error("Keenable search response is incomplete");
      const results: PsSearchResultItem[] = payload.results
        .slice(0, numberOfResults)
        .map((item, index) => {
          if (
            typeof item.url !== "string" ||
            !/^https?:$/.test(new URL(item.url).protocol)
          )
            throw new Error("Invalid Keenable search result URL");
          return {
            url: item.url,
            title: String(item.title ?? ""),
            description: String(item.snippet ?? ""),
            date: typeof item.published_at === "string" ? item.published_at : "",
            originalPosition: index + 1,
          };
        });
      usage.resultCount = results.length;
      return { results, usage: { ...usage } };
    } catch {
      // Never leak authorization headers or provider error bodies in thrown errors.
      throw new Error(
        "Keenable search failed or returned incomplete data; inspect recorded usage before retrying",
      );
    }
  }
}
