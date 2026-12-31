import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";

const endpoint = "https://mcp.parallel.ai/mcp?tools=web_search";
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

type Fields = Record<string, unknown>;
function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The published package moves deepResearch up one directory during repack.
function clientInfo() {
  const path = findPackageJSON("./", import.meta.url);
  if (!path) throw new Error("Missing agents package metadata");
  const { name, version } = JSON.parse(readFileSync(path, "utf8")) as {
    name: string;
    version: string;
  };
  return { name: name.replace("@", "").replace("/", "-"), version };
}

class SearchError extends Error {}

function retryDelay(value: string | null): string {
  // Never relay the raw header. Retry-After is either seconds or an HTTP date.
  if (!value) return "";
  const delay = /^\d{1,9}$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(delay) && delay >= 0
    ? `, retry after ${delay} seconds`
    : "";
}

function rpcResult(data: string, id: number): Fields | undefined {
  const message: unknown = JSON.parse(data);
  if (!isObject(message) || message.jsonrpc !== "2.0")
    throw new SearchError("Invalid Parallel MCP message");
  // Server requests, notifications and replies to other calls are not results.
  if ("method" in message || message.id !== id) return;
  if ("error" in message || !isObject(message.result))
    throw new SearchError("Parallel MCP request failed");
  return message.result;
}

async function readResult(response: Response, id: number, signal: AbortSignal) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const events = type === "text/event-stream";
  if (!response.body || (!events && type !== "application/json")) {
    void response.body?.cancel().catch(() => undefined);
    throw new SearchError("Invalid Parallel response type");
  }
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024)
        throw new SearchError("Parallel response exceeds 2 MiB");
      buffer += decoder.decode(value, { stream: true });
      if (!events) continue;

      // An event or a UTF-8 sequence can span chunks. Do not wait for EOF.
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n");
        if (!data.trim()) continue;
        const result = rpcResult(data, id);
        if (result) return result;
      }
    }
    if (!events) {
      const result = rpcResult(buffer + decoder.decode(), id);
      if (result) return result;
    }
    throw new SearchError("Missing matching Parallel response");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function searchRows(result: Fields): unknown[] {
  if (result.isError)
    throw new SearchError("Parallel web search failed");
  const data = result.structuredContent;
  if (isObject(data) && Array.isArray(data.results)) return data.results;
  if (!Array.isArray(result.content))
    throw new SearchError("Invalid Parallel search result");

  const rows: unknown[] = [];
  let hasResults = false;
  for (const block of result.content) {
    if (!isObject(block) || block.type !== "text" || typeof block.text !== "string")
      continue;
    const text = block.text.trim();
    if (text.startsWith("{")) {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed) && Array.isArray(parsed.results)) {
        hasResults = true;
        for (const row of parsed.results) rows.push(row);
      } else if (isObject(parsed) && "url" in parsed) rows.push(parsed);
      continue;
    }
    // Text results carry a title and a labelled source, followed by excerpts.
    const entries = text.split(/\n(?=(?:#+ |Title: )[^\n]+\nURL: )/);
    for (const entry of entries) {
      const [title, source, ...lines] = entry.split(/\r?\n/);
      if (!source?.startsWith("URL: ")) continue;
      const date = lines[0]?.match(/^Published(?: Date)?: (.+)/i)?.[1];
      rows.push({
        title: title.replace(/^(?:#+ |Title: )/, ""),
        url: source.slice(5).trim(),
        publish_date: date,
        excerpts: [lines.slice(date ? 1 : 0).join("\n").trim()],
      });
    }
  }
  if (!hasResults && !rows.length && result.content.length)
    throw new SearchError("Invalid Parallel search result");
  return rows;
}

function citations(result: Fields, limit: number): PsSearchResultItem[] {
  const items: PsSearchResultItem[] = [];
  const seen = new Set<string>();
  const rows = searchRows(result);
  for (const row of rows) {
    if (!isObject(row) || typeof row.url !== "string") continue;
    if (!/^https?:\/\/[^/\s]\S*$/i.test(row.url)) continue;
    const url = URL.parse(row.url);
    if (!url || url.username || url.password) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    items.push({
      url: url.href,
      title: typeof row.title === "string" ? row.title : url.hostname,
      date: typeof row.publish_date === "string" ? row.publish_date : "",
      description: Array.isArray(row.excerpts)
        ? row.excerpts.filter((s) => typeof s === "string").join("\n")
        : "",
      originalPosition: items.length + 1,
    });
    if (items.length === limit) break;
  }
  if (rows.length && !items.length)
    throw new SearchError("No valid Parallel search URLs");
  return items;
}

/** One anonymous MCP session per search. Never retry or switch providers. */
export class ParallelSearchApi {
  readonly needsAiModel = false;
  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly timeoutMs = 30_000,
  ) {}

  async search(
    query: string,
    numberOfResults: number,
    options: PsSearchOptions & { signal?: AbortSignal } = {},
  ): Promise<PsSearchResultItem[]> {
    query = query.trim();
    if (!query || query.length > 500)
      throw new SearchError("Parallel query must contain 1–500 characters");
    if (
      !Number.isInteger(numberOfResults) ||
      numberOfResults < 1 ||
      numberOfResults > 100
    )
      throw new SearchError("Parallel search requires 1–100 results");
    if (options.before || options.after || options.sort || options.dateRestrict)
      throw new SearchError("Parallel search does not support date filters or sorting");

    const client = clientInfo();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([timeout, options.signal])
      : timeout;
    const headers = new Headers({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "user-agent": `${client.name}/${client.version}`,
    });
    const send = (init: RequestInit) => this.request(endpoint, {
      headers: new Headers(headers),
      credentials: "omit",
      redirect: "error",
      ...init,
    });

    const post = async (method: string, params?: Fields, id?: number) => {
      signal.throwIfAborted();
      const response = await send({
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
      });
      const session = response.headers.get("mcp-session-id");
      if (method === "initialize" && session)
        headers.set("mcp-session-id", session);
      if (!response.ok || id === undefined) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 429) {
          const delay = retryDelay(response.headers.get("retry-after"));
          throw new SearchError(`Parallel search rate limited (HTTP 429${delay})`);
        }
        if (!response.ok)
          throw new SearchError(`Parallel search failed (HTTP ${response.status})`);
        return {};
      }
      return readResult(response, id, signal);
    };

    try {
      const init = await post("initialize", {
        protocolVersion: versions[0],
        capabilities: {},
        clientInfo: client,
      }, 1);
      if (
        typeof init.protocolVersion !== "string" ||
        !versions.includes(init.protocolVersion)
      )
        throw new SearchError("Unsupported Parallel MCP version");
      headers.set("mcp-protocol-version", init.protocolVersion);
      await post("notifications/initialized");
      const result = await post("tools/call", {
        name: "web_search",
        arguments: {
          objective: `Find relevant sources for: ${query}`,
          search_queries: [query],
        },
      }, 2);
      return citations(result, numberOfResults);
    } catch (error) {
      if (options.signal?.aborted) throw new SearchError("Parallel search cancelled");
      if (timeout.aborted) throw new SearchError("Parallel search timed out");
      if (error instanceof SearchError) throw error;
      // Fetch and JSON errors can contain query text, headers or response data.
      throw new SearchError("Parallel search failed");
    } finally {
      if (headers.has("mcp-session-id")) {
        try {
          const response = await send({
            method: "DELETE",
            signal: AbortSignal.timeout(2_000),
          });
          void response.body?.cancel().catch(() => undefined);
        } catch {
          // Cleanup must not replace the search result or failure.
        }
      }
    }
  }
}
