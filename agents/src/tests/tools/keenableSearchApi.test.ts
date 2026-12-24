import test from "node:test";
import assert from "node:assert/strict";
import { selectSearchProvider } from "../../deepResearch/firecrawlSearchApi.js";
import { KeenableSearchApi } from "../../deepResearch/keenableSearchApi.js";

test("Keenable is explicit-only and does not change automatic priority", () => {
  const env = {
    GOOGLE_SEARCH_API_KEY: "google",
    GOOGLE_SEARCH_API_CX_ID: "cx",
    AZURE_BING_SEARCH_KEY: "bing",
    FIRECRAWL_API_KEY: "firecrawl",
    KEENABLE_API_KEY: "keenable",
  };
  assert.equal(selectSearchProvider(env), "google");
  assert.equal(
    selectSearchProvider({ ...env, PS_SEARCH_PROVIDER: "keenable" }),
    "keenable",
  );
  assert.throws(() =>
    selectSearchProvider({ KEENABLE_API_KEY: "keenable" }),
  );
  assert.throws(() =>
    selectSearchProvider({
      PS_SEARCH_PROVIDER: "keenable",
      AZURE_BING_SEARCH_KEY: "bing",
    }),
  );
});

test("Keenable adapter sends /v1/search request and maps snippet results", async () => {
  let calls = 0;
  const api = new KeenableSearchApi("fixture-key", async (url, init) => {
    calls++;
    assert.equal(url, "https://api.keenable.ai/v1/search");
    assert.equal(init?.method, "POST");
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer fixture-key");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.query, "Idaho nursing");
    assert.equal(body.max_results, 3);
    assert.equal(body.disable_cards, true);
    assert.equal(body.published_after, "2025-01-01");
    assert.equal(body.published_before, "2026-10-16");
    return Response.json(
      {
        results: [
          {
            url: "https://example.gov/license",
            title: "License",
            snippet: "Qualifications",
            published_at: "2026-05-01T00:00:00Z",
          },
        ],
      },
      { headers: { "x-request-id": "req-1" } },
    );
  });
  const result = await api.searchWithUsage("Idaho nursing", 3, {
    before: "2026-10-16",
    after: "2025-01-01",
  });
  assert.deepEqual(result.results, [
    {
      url: "https://example.gov/license",
      title: "License",
      description: "Qualifications",
      date: "2026-05-01T00:00:00Z",
      originalPosition: 1,
    },
  ]);
  assert.equal(result.usage.requestId, "req-1");
  assert.equal(result.usage.resultCount, 1);
  assert.equal(api.usage.length, 1);
  await assert.rejects(api.search("q", 101));
  await assert.rejects(api.search("q", 1, { before: "2026-02-30" }));
  assert.equal(calls, 1);
});

test("Keenable failures never retry and do not expose credentials", async () => {
  for (const response of [undefined, { results: "bad" }]) {
    let calls = 0;
    const api = new KeenableSearchApi("secret-fixture", async () => {
      calls++;
      if (!response) throw new Error("transport secret-fixture");
      return Response.json(response);
    });
    await assert.rejects(api.search("q", 1), (error) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes("secret-fixture"));
      return true;
    });
    assert.equal(calls, 1);
  }
});
