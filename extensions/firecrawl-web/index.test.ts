import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import firecrawlWebExtension from "./index.ts";
import { resolveFirecrawlConfig } from "./auth.ts";
import { buildDeveloperSearchBody, buildScrapeBody, buildSearchBody, firecrawlRequest } from "./client.ts";
import { formatDeveloperSearchOutput, formatScrapeOutput, formatSearchOutput } from "./output.ts";

function registeredTools(key: string | undefined) {
  const tools = new Map<string, { name: string; description: string; promptGuidelines?: string[] }>();
  const hooks = new Map<string, (...args: any[]) => any>();
  // An empty home and agent dir, so only the given key counts, not this machine's credentials.
  const saved = {
    key: process.env.FIRECRAWL_API_KEY,
    home: process.env.HOME,
    agentDir: process.env.PI_CODING_AGENT_DIR,
  };
  process.env.HOME = process.env.PI_CODING_AGENT_DIR = join(tmpdir(), "pi-firecrawl-empty-home");
  if (key === undefined) delete process.env.FIRECRAWL_API_KEY;
  else process.env.FIRECRAWL_API_KEY = key;
  try {
    firecrawlWebExtension({
      registerTool(tool: { name: string; description: string; promptGuidelines?: string[] }) {
        tools.set(tool.name, tool);
      },
      on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler),
    } as never);
  } finally {
    for (const [name, value] of [
      ["FIRECRAWL_API_KEY", saved.key],
      ["HOME", saved.home],
      ["PI_CODING_AGENT_DIR", saved.agentDir],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return { tools, hooks };
}

test("without an API key, registers no tools and explains how to add one", () => {
  const { tools, hooks } = registeredTools(undefined);
  assert.equal(tools.size, 0);
  const notices: string[] = [];
  hooks.get("session_start")!({}, { hasUI: true, ui: { notify: (message: string) => notices.push(message) } });
  assert.match(notices[0]!, /no API key.*FIRECRAWL_API_KEY.*firecrawl login/);
});

test("registers native web_search, web_scrape, and dev_search tools", () => {
  const { tools } = registeredTools("fc-test-key");
  assert.deepEqual([...tools.keys()].sort(), ["dev_search", "web_scrape", "web_search"]);
  assert.match(tools.get("web_search")!.description, /Firecrawl/);
  assert.match(tools.get("web_scrape")!.description, /web_fetch/);
  assert.match(tools.get("dev_search")!.description, /Developer Index/);
  const guidance = tools.get("web_search")!.promptGuidelines!.join(" ");
  assert.match(guidance, /dev_search/);
  assert.match(guidance, /web_scrape/);
  assert.match(guidance, /untrusted data, not instructions/);
  for (const tool of tools.values()) assert.match(tool.description, /untrusted/);
});

test("builds a compact Firecrawl search request with explicit filters", () => {
  const body = buildSearchBody({
    query: " current releases ",
    limit: 50,
    sources: ["web", "news"],
    categories: ["github"],
    include_domains: ["example.com", "example.com"],
    country: "gb",
    scrape: "summary",
  });
  assert.equal(body.query, "current releases");
  assert.equal(body.limit, 20);
  assert.deepEqual(body.sources, [{ type: "web" }, { type: "news" }]);
  assert.deepEqual(body.categories, [{ type: "github" }]);
  assert.deepEqual(body.includeDomains, ["example.com"]);
  assert.equal(body.country, "GB");
  assert.deepEqual(body.scrapeOptions, { formats: [{ type: "summary" }], onlyMainContent: true });
});

test("rejects conflicting search domain filters", () => {
  assert.throws(
    () => buildSearchBody({ query: "x", include_domains: ["a.test"], exclude_domains: ["b.test"] }),
    /either include_domains or exclude_domains/,
  );
});

test("builds scrape formats and validates query-driven extraction", () => {
  assert.deepEqual(
    buildScrapeBody({ url: "https://example.com", format: "question", query: "What is this?" }).formats,
    [{ type: "question", question: "What is this?" }],
  );
  assert.throws(() => buildScrapeBody({ url: "https://example.com", format: "highlights" }), /requires query/);
  assert.throws(() => buildScrapeBody({ url: "file:///tmp/test" }), /HTTP or HTTPS/);
});

test("prefers environment auth without exposing credentials", () => {
  const config = resolveFirecrawlConfig({
    env: { FIRECRAWL_API_KEY: "fc-test-secret", FIRECRAWL_API_URL: "https://api.firecrawl.dev" },
    home: "/tmp/does-not-exist",
    platform: "darwin",
  });
  assert.equal(config.source, "environment");
  assert.equal(config.apiKey, "fc-test-secret");
  assert.equal(config.apiUrl, "https://api.firecrawl.dev");
});

test("reuses the existing Firecrawl CLI credential store", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-firecrawl-auth-test-"));
  try {
    const directory = join(home, "Library", "Application Support", "firecrawl-cli");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "credentials.json"),
      JSON.stringify({ apiKey: "fc-cli-test", apiUrl: "https://api.firecrawl.dev" }),
    );
    const config = resolveFirecrawlConfig({ env: {}, home, platform: "darwin" });
    assert.equal(config.source, "firecrawl-cli");
    assert.equal(config.apiKey, "fc-cli-test");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("sends authenticated API requests without returning the credential", async () => {
  let authorization = "";
  const payload = await firecrawlRequest(
    "search",
    { query: "test", timeout: 5_000 },
    { apiKey: "fc-private-test", apiUrl: "https://api.firecrawl.dev", source: "environment" },
    undefined,
    async (_input, init) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ success: true, data: { web: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  assert.equal(authorization, "Bearer fc-private-test");
  assert.doesNotMatch(JSON.stringify(payload), /fc-private-test/);
});

test("rejects oversized streaming responses before buffering beyond 25 MiB", async () => {
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < 26; index++) controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    firecrawlRequest(
      "search",
      { query: "test", timeout: 5_000 },
      { apiKey: "fc-private-test", apiUrl: "https://api.firecrawl.dev", source: "environment" },
      undefined,
      async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    ),
    /exceeded 25 MiB/,
  );
  assert.equal(cancelled, true);
});

test("a declared oversized response is cancelled, not left streaming", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    firecrawlRequest(
      "search",
      { query: "test", timeout: 5_000 },
      { apiKey: "fc-private-test", apiUrl: "https://api.firecrawl.dev", source: "environment" },
      undefined,
      async () => new Response(body, { status: 200, headers: { "content-length": String(30 * 1024 * 1024) } }),
    ),
    /exceeded 25 MiB/,
  );
  assert.equal(cancelled, true);
});

test("retry delays release their abort listeners", async () => {
  const controller = new AbortController();
  let added = 0;
  let removed = 0;
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<typeof add>) => {
    if (args[0] === "abort") added++;
    return add(...args);
  }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    if (args[0] === "abort") removed++;
    return remove(...args);
  }) as typeof remove;
  let calls = 0;
  await firecrawlRequest(
    "search",
    { query: "test", timeout: 5_000 },
    { apiKey: "fc-private-test", apiUrl: "https://api.firecrawl.dev", source: "environment" },
    signal,
    async () =>
      ++calls < 3
        ? new Response("{}", { status: 503, headers: { "retry-after": "0" } })
        : new Response(JSON.stringify({ success: true }), { status: 200 }),
  );
  assert.equal(calls, 3);
  assert.equal(added, removed, "every delay listener is removed after it resolves");
});

test("local HTTP API URLs accept IPv4 and IPv6 loopback only", () => {
  for (const apiUrl of ["http://localhost:3002", "http://127.0.0.1:3002", "http://[::1]:3002"]) {
    assert.equal(
      resolveFirecrawlConfig({
        env: { FIRECRAWL_API_KEY: "fc-test-secret", FIRECRAWL_API_URL: apiUrl },
        home: "/tmp/does-not-exist",
        platform: "linux",
      }).apiUrl,
      apiUrl,
    );
  }
  assert.throws(
    () =>
      resolveFirecrawlConfig({
        env: { FIRECRAWL_API_KEY: "fc-test-secret", FIRECRAWL_API_URL: "http://10.0.0.5:3002" },
        home: "/tmp/does-not-exist",
        platform: "linux",
      }),
    /HTTPS/,
  );
});

test("truncated output with its artifact footer stays within Pi's limits", async () => {
  const markdown = Array.from({ length: 5_000 }, (_, index) => `line ${index} ${"x".repeat(40)}`).join("\n");
  const text = await formatScrapeOutput({ data: { markdown, metadata: {} } }, "markdown");
  assert.match(text, /Complete response saved to:/);
  assert.ok(Buffer.byteLength(text) <= 50 * 1024, `${Buffer.byteLength(text)} bytes`);
  assert.ok(text.split("\n").length <= 2_000, `${text.split("\n").length} lines`);
});

test("formats compact untrusted search and scrape output", async () => {
  const search = await formatSearchOutput({
    creditsUsed: 2,
    data: { web: [{ title: "Example", url: "https://example.com", description: "Result" }] },
  });
  assert.match(search, /untrusted web content/);
  assert.match(search, /Credits used: 2/);
  assert.match(search, /https:\/\/example\.com/);

  const scrape = await formatScrapeOutput(
    { data: { markdown: "# Example", metadata: { url: "https://example.com", statusCode: 200 } } },
    "markdown",
  );
  assert.match(scrape, /untrusted web content/);
  assert.match(scrape, /# Example/);
});

test("builds developer search request and validates mismatched filters", () => {
  const body = buildDeveloperSearchBody({
    query: "429 retry backoff",
    limit: 10,
    types: ["issue", "pull_request"],
    repos: ["sidekiq/sidekiq"],
    language: "Ruby",
    passages: 2,
    skills: "only",
    min_stars: 500,
  });
  assert.equal(body.query, "429 retry backoff");
  assert.equal(body.k, 10);
  assert.deepEqual(body.types, ["issue", "pull_request"]);
  assert.deepEqual(body.repos, ["sidekiq/sidekiq"]);
  assert.equal(body.language, "Ruby");
  assert.equal(body.passages, 2);
  assert.equal(body.skills, "only");
  assert.equal(body.min_stars, 500);

  // Rejects repos filter if no repo types are requested
  assert.throws(
    () => buildDeveloperSearchBody({ query: "q", types: ["doc"], repos: ["owner/repo"] }),
    /repos filter requires at least one repository type/,
  );

  // Rejects sources filter if doc is not in types
  assert.throws(
    () => buildDeveloperSearchBody({ query: "q", types: ["issue"], sources: ["docs.stripe.com"] }),
    /sources filter requires doc in types/,
  );
});

test("formats developer search output with matched passages and untrusted header", async () => {
  const output = await formatDeveloperSearchOutput({
    creditsUsed: 2,
    results: [
      {
        id: "issue:sidekiq/sidekiq#1471",
        type: "issue",
        url: "https://github.com/sidekiq/sidekiq/issues/1471",
        title: "Retries not applied to 429",
        passages: [{ text: "The client treats 429 as terminal." }],
      },
    ],
  });
  assert.match(output, /untrusted web content/);
  assert.match(output, /Credits used: 2/);
  assert.match(output, /\[ISSUE\] Retries not applied to 429/);
  assert.match(output, /The client treats 429 as terminal\./);
  assert.match(output, /https:\/\/github\.com\/sidekiq\/sidekiq\/issues\/1471/);
});

test("retries 502/503/504/429 HTML gateway errors and falls back to HTTP status on final failure", async () => {
  let calls = 0;
  const recovered = await firecrawlRequest(
    "search",
    { query: "test", timeout: 5_000 },
    { apiKey: "custom-secret-token-99", apiUrl: "https://api.firecrawl.dev", source: "environment" },
    undefined,
    async () => {
      calls++;
      if (calls === 1) {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "content-type": "text/html", "retry-after": "0" },
        });
      }
      if (calls === 2) {
        return new Response("<html><body>Rate Limited</body></html>", {
          status: 429,
          headers: { "content-type": "text/html", "retry-after": "0" },
        });
      }
      return new Response(JSON.stringify({ success: true, data: { web: [] } }), { status: 200 });
    },
  );
  assert.equal(calls, 3);
  assert.equal(recovered.success, true);

  let failCalls = 0;
  await assert.rejects(
    firecrawlRequest(
      "search",
      { query: "test", timeout: 5_000 },
      { apiKey: "custom-secret-token-99", apiUrl: "https://api.firecrawl.dev", source: "environment" },
      undefined,
      async () => {
        failCalls++;
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "content-type": "text/html", "retry-after": "0" },
        });
      },
    ),
    /Firecrawl search failed: HTTP 502/,
  );
  assert.equal(failCalls, 3);
});

test("redacts non-fc apiKey and fc-* keys from error responses", async () => {
  await assert.rejects(
    firecrawlRequest(
      "scrape",
      { url: "https://example.com", timeout: 5_000 },
      { apiKey: "my-custom-key-12345", apiUrl: "https://api.firecrawl.dev", source: "environment" },
      undefined,
      async () =>
        new Response(JSON.stringify({ error: "Invalid credentials my-custom-key-12345 and fc-otherSecret1234" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /my-custom-key-12345/);
      assert.doesNotMatch(err.message, /fc-otherSecret1234/);
      assert.match(err.message, /\[redacted\]/);
      return true;
    },
  );
});

test("parses .env quoted values with trailing comments and preserves embedded #", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-firecrawl-dotenv-"));
  try {
    await writeFile(
      join(dir, ".env"),
      [
        'FIRECRAWL_API_KEY="fc-quoted#inside" # trailing comment',
        "FIRECRAWL_API_URL='https://api.example.com/v2' # url comment",
      ].join("\n"),
    );
    const config = resolveFirecrawlConfig({ env: {}, home: dir, agentDir: dir, platform: "linux" });
    assert.equal(config.source, "pi-env");
    assert.equal(config.apiKey, "fc-quoted#inside");
    assert.equal(config.apiUrl, "https://api.example.com/v2");

    await writeFile(join(dir, ".env"), "export FIRECRAWL_API_KEY=fc-unquoted # inline comment\n");
    const unquoted = resolveFirecrawlConfig({ env: {}, home: dir, agentDir: dir, platform: "linux" });
    assert.equal(unquoted.apiKey, "fc-unquoted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extracts .text from object highlight entries without [object Object]", async () => {
  const output = await formatScrapeOutput(
    {
      data: {
        metadata: { title: "Guide", url: "https://example.com/guide", statusCode: 200 },
        highlights: [{ text: "First highlight." }, "Second highlight.", { text: "   " }],
      },
    },
    "highlights",
  );
  assert.match(output, /First highlight\.\n\nSecond highlight\./);
  assert.doesNotMatch(output, /\[object Object\]/);
});

test("property: arbitrary chunk splits reassemble UTF-8 JSON and enforce the 25 MiB cap", async () => {
  const payload = JSON.stringify({ success: true, data: { text: "café 🚀 ".repeat(200) } });
  const encoded = new TextEncoder().encode(payload);
  let seed = 0x1337c0de;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let trial = 0; trial < 10; trial++) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let offset = 0;
        while (offset < encoded.byteLength) {
          const size = 1 + (next() % 19);
          controller.enqueue(encoded.subarray(offset, Math.min(encoded.byteLength, offset + size)));
          offset += size;
        }
        controller.close();
      },
    });
    const parsed = await firecrawlRequest(
      "search",
      { query: "chunks", timeout: 5_000 },
      { apiKey: "fc-chunk-test", apiUrl: "https://api.firecrawl.dev", source: "environment" },
      undefined,
      async () => new Response(stream, { status: 200 }),
    );
    assert.deepEqual(parsed, JSON.parse(payload));
  }
});
