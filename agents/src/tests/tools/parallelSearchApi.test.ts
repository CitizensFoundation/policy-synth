import assert from "node:assert/strict";
import test from "node:test";
import { BaseSearchWebAgent } from "../../deepResearch/searchWeb.js";
import { selectSearchProvider } from "../../deepResearch/firecrawlSearchApi.js";
import { ParallelSearchApi } from "../../deepResearch/parallelSearchApi.js";
import { GoogleSearchApi } from "../../deepResearch/googleSearchApi.js";
import { BingSearchApi } from "../../deepResearch/bingSearchApi.js";

const version = "2025-06-18";
const url = "https://example.org/report";
const row = { url, title: "Report", publish_date: "2025-03-01", excerpts: ["A", "B"] };
const reply = (result: unknown, id = 2) => Response.json({ jsonrpc: "2.0", id, result });
const success = () => reply({ structuredContent: { results: [row] } });

function server(
  tool: (init: RequestInit) => Response | Promise<Response> = success,
  session = true,
  negotiated = version,
) {
  const methods: string[] = [];
  const request: typeof fetch = async (target, init = {}) => {
    assert.equal(target, "https://mcp.parallel.ai/mcp?tools=web_search");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    assert.match(headers.get("user-agent")!, /^policysynth-agents\/\d+\.\d+\.\d+/);
    assert.equal(headers.get("accept"), "application/json, text/event-stream");
    for (const key of ["authorization", "x-api-key", "cookie"])
      assert.equal(headers.has(key), false);
    const method: string = init.method === "DELETE"
      ? "DELETE" : JSON.parse(String(init.body)).method;
    methods.push(method);
    if (method === "initialize") {
      const response = reply({ protocolVersion: negotiated }, 1);
      if (session) response.headers.set("mcp-session-id", "test");
      return response;
    }
    assert.equal(headers.get("mcp-session-id"), session ? "test" : null);
    if (method === "DELETE") {
      assert.equal(init.signal?.aborted, false);
      return new Response(null, { status: 204 });
    }
    assert.equal(headers.get("mcp-protocol-version"), negotiated);
    if (method === "notifications/initialized")
      return new Response(null, { status: 202 });
    assert.equal(method, "tools/call");
    return tool(init);
  };
  return { methods, request };
}

const sequence = ["initialize", "notifications/initialized", "tools/call", "DELETE"];

test("Parallel requires opt-in and never intercepts another provider", async (t) => {
  const env: NodeJS.ProcessEnv = { PARALLEL_API_KEY: "ignored" };
  t.mock.property(process, "env", env);
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected request");
  });
  const agent = new BaseSearchWebAgent();
  await assert.rejects(agent.callSearchApi("x", 1), /Missing search API key/);
  assert.equal(selectSearchProvider({ PS_SEARCH_PROVIDER: "parallel" }), "parallel");
  env.KEENABLE_API_KEY = "test";
  assert.throws(() => selectSearchProvider(), /Missing search API key/);
  env.FIRECRAWL_API_KEY = "test";
  const fire = t.mock.method(agent.firecrawlSearchApi, "search", async () => []);
  const keen = t.mock.method(agent.keenableSearchApi, "search", async () => []);
  const bing = t.mock.method(BingSearchApi.prototype, "search", async () => []);
  const google = t.mock.method(GoogleSearchApi.prototype, "search", async () => []);
  await agent.callSearchApi("x", 1);
  env.AZURE_BING_SEARCH_KEY = "test";
  await agent.callSearchApi("x", 1);
  env.GOOGLE_SEARCH_API_KEY = env.GOOGLE_SEARCH_API_CX_ID = "test";
  await agent.callSearchApi("x", 1);
  env.PS_SEARCH_PROVIDER = "keenable";
  await agent.callSearchApi("x", 1);
  delete env.KEENABLE_API_KEY;
  await assert.rejects(agent.callSearchApi("x", 1), /Missing credentials/);
  for (const provider of [fire, bing, google, keen])
    assert.equal(provider.mock.callCount(), 1);
  assert.equal(network.mock.callCount(), 0);
});

test("shared dispatcher searches repeated queries and deduplicates by research id", async (t) => {
  t.mock.property(process, "env", {
    PS_SEARCH_PROVIDER: "parallel",
    FIRECRAWL_API_KEY: "unused",
    PARALLEL_API_KEY: "unused",
  });
  const query = "住宅政策";
  const { request, methods } = server((init) => {
    const { params } = JSON.parse(String(init.body));
    assert.equal(params.name, "web_search");
    assert.deepEqual(params.arguments.search_queries, [query]);
    assert.ok(params.arguments.objective.includes(query));
    assert.deepEqual(Object.keys(params.arguments).sort(), ["objective", "search_queries"]);
    return success();
  });
  t.mock.method(globalThis, "fetch", request);
  const agent = new BaseSearchWebAgent();
  const { searchResults } = await agent.getQueryResults([query, query], "a");
  assert.deepEqual(searchResults, [{
    url, title: "Report", description: "A\nB", date: "2025-03-01", originalPosition: 1,
  }]);
  assert.deepEqual((await agent.getQueryResults([query], "a")).searchResults, []);
  assert.deepEqual((await agent.getQueryResults([query], "b")).searchResults, searchResults);
  assert.deepEqual(methods, [...sequence, ...sequence, ...sequence, ...sequence]);
});

test("empty, excessive, filtered and pre-cancelled searches make no requests", async () => {
  const { request, methods } = server();
  const api = new ParallelSearchApi(request);
  for (const query of [" ", "x".repeat(501)])
    await assert.rejects(api.search(query, 1), /query/);
  for (const n of [0, -1, 1.5, NaN, 101])
    await assert.rejects(api.search("x", n), /results/);
  for (const key of ["after", "before", "sort", "dateRestrict"])
    await assert.rejects(api.search("x", 1, { [key]: "restricted" }), /filters/);
  await assert.rejects(api.search("x", 1, { signal: AbortSignal.abort() }), /cancelled/);
  assert.deepEqual(methods, []);
});

test("JSON text results keep only distinct HTTP citations up to the requested limit", async () => {
  const results = [
    null, { url: "invalid" }, { url: "javascript:void(0)" }, { url: "https:bad" },
    { url: "https://user:pass@example.org" }, row, row,
    { url: "http://example.com" }, { url: "https://example.net" },
  ];
  const { request, methods } = server(() => reply({
    content: [{ type: "text", text: JSON.stringify({ results }) }],
  }), false);
  const items = await new ParallelSearchApi(request).search("x".repeat(500), 2);
  assert.deepEqual(items.map((r) => r.url), [url, "http://example.com/"]);
  assert.deepEqual(methods, sequence.slice(0, 3));
});

test("valid empty structured and text result sets return no citations", async () => {
  for (const result of [
    { structuredContent: { results: [] } },
    { content: [{ type: "text", text: JSON.stringify({ results: [] }) }] },
  ]) {
    const { request } = server(() => reply(result));
    assert.deepEqual(await new ParallelSearchApi(request).search("x", 1), []);
  }
});

test("split SSE skips other replies, notifications and server requests and closes before EOF", async () => {
  let closed = false;
  const message = { jsonrpc: "2.0", id: 2, result: {
    content: [{ type: "text", text: `# Ísland\nURL: ${url}\nPublished: 2024-01-01\n\nExcerpt` }],
  }};
  const stream = new ReadableStream({
    start(controller) {
      const frames = [
        { jsonrpc: "2.0", method: "notifications/progress" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: "2", error: {} },
        message,
      ];
      const data = frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join("");
      for (const byte of Buffer.from(": keepalive\n\n" + data))
        controller.enqueue(Uint8Array.of(byte));
    },
    cancel() { closed = true; },
  });
  const { request, methods } = server(() => new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  }));
  const [item] = await new ParallelSearchApi(request).search("x", 1);
  assert.equal(item.title, "Ísland");
  assert.equal(item.description, "Excerpt");
  assert.equal(closed, true);
  assert.deepEqual(methods, sequence);
});

test("rejects unsupported protocol versions and cleans up before tool use", async () => {
  const { request, methods } = server(success, true, "unsupported");
  await assert.rejects(new ParallelSearchApi(request).search("x", 1), /version/);
  assert.deepEqual(methods, ["initialize", "DELETE"]);
});

test("fails closed on invalid responses and never retries or exposes provider data", async () => {
  const failures: Array<() => Response> = [
    () => reply({}, 7),
    () => Response.json({ jsonrpc: "2.0", id: 2, method: "ping", result: {} }),
    () => Response.json({ jsonrpc: "2.0", id: 2, error: { message: "private" } }),
    () => reply({ isError: true, content: [{ type: "text", text: "private" }] }),
    () => reply({ structuredContent: { results: [{ url: "private" }] } }),
    () => new Response("private", { headers: { "content-type": "application/json" } }),
    () => new Response("private", { status: 503 }),
    () => new Response("private", { status: 429, headers: { "retry-after": "private" } }),
    () => Response.redirect("https://example.org/private"),
    () => { throw new Error("private"); },
  ];
  for (const fail of failures) {
    const { request, methods } = server(fail);
    await assert.rejects(new ParallelSearchApi(request).search("private", 1), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Parallel/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.deepEqual(methods, sequence);
  }
});

test("429 surfaces a safe retry delay without retrying or falling back", async (t) => {
  t.mock.property(process, "env", { PS_SEARCH_PROVIDER: "parallel", FIRECRAWL_API_KEY: "unused" });
  const { request, methods } = server(() => new Response("private", {
    status: 429, headers: { "retry-after": "60" },
  }));
  t.mock.method(globalThis, "fetch", request);
  const agent = new BaseSearchWebAgent();
  const fallback = t.mock.method(agent.firecrawlSearchApi, "search", async () => []);
  await assert.rejects(agent.callSearchApi("x", 1), /HTTP 429, retry after 60 seconds/);
  assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(methods, sequence);
});

test("limits both JSON and SSE while streaming", async () => {
  for (const type of ["application/json", "text/event-stream"]) {
    const { request, methods } = server(() => new Response("x".repeat(2 ** 21 + 1), {
      headers: { "content-type": type },
    }));
    await assert.rejects(new ParallelSearchApi(request).search("x", 1), /2 MiB/);
    assert.deepEqual(methods, sequence);
  }
});

test("timeout and cancellation close stalled streams and use a fresh cleanup signal", async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    let closed = false;
    const { request, methods } = server(() => {
      if (abort) setImmediate(() => controller.abort("private"));
      return new Response(new ReadableStream({
        cancel() { closed = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    // AbortSignal.timeout uses an unref'ed timer. Keep this test alive until it fires.
    const guard = setTimeout(() => controller.abort(), 1000);
    try {
      const api = new ParallelSearchApi(request, abort ? 500 : 20);
      await assert.rejects(api.search("x", 1, { signal: controller.signal }),
        abort ? /cancelled/ : /timed out/);
      assert.ok(closed);
      assert.deepEqual(methods, sequence);
    } finally {
      clearTimeout(guard);
    }
  }
});

test("cleanup errors do not mask success or failure", async () => {
  for (const ok of [true, false]) {
    const { request } = server(ok ? success : () => reply({ isError: true }));
    const api = new ParallelSearchApi(async (target, init) => {
      if (init?.method === "DELETE") throw new Error("private");
      return request(target, init);
    });
    if (ok) assert.equal((await api.search("x", 1))[0].url, url);
    else await assert.rejects(api.search("x", 1), /web search failed/);
  }
});
