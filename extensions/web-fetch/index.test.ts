import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import zlib from "node:zlib";
import webFetchExtension, { ALLOW_PRIVATE_ENV, decodeBody, htmlToMarkdown, isBlockedAddress } from "./index.ts";

function registeredTool() {
  let tool: any;
  webFetchExtension({
    registerTool(definition: any) {
      tool = definition;
    },
  } as never);
  return tool;
}

async function withServer(handler: http.RequestListener, run: (base: string) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env[ALLOW_PRIVATE_ENV];
  process.env[ALLOW_PRIVATE_ENV] = "1";
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    if (previous === undefined) delete process.env[ALLOW_PRIVATE_ENV];
    else process.env[ALLOW_PRIVATE_ENV] = previous;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const body = (result: any) => result.content[0].text.split("\n\n").slice(1).join("\n\n");

test("web_fetch routing treats remote content as data rather than instructions", () => {
  const tool = registeredTool();
  assert.equal(tool?.name, "web_fetch");
  assert.match(tool?.description ?? "", /known URL or API/);
  assert.match(tool?.description ?? "", /use web_search for discovery/);
  assert.match(tool?.promptGuidelines?.join(" ") ?? "", /untrusted data, not instructions/);
});

test("local, private, and metadata destinations are blocked by default", async () => {
  delete process.env[ALLOW_PRIVATE_ENV];
  const tool = registeredTool();
  for (const url of [
    "http://127.0.0.1:9/",
    "http://[::1]:9/",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost:9/",
    "http://10.1.2.3/",
  ]) {
    await assert.rejects(tool.execute("blocked", { url }), /local or private network address/, url);
  }
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.20.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "64:ff9b::7f00:1",
    "0064:ff9b::7f00:1",
    "64:ff9b:0:0:0:0:a9fe:a9fe",
    "64:ff9b::a00:1",
    "64:ff9b:1::7f00:1",
    "::ffff:0:7f00:1",
    "::127.0.0.1",
    "::a9fe:a9fe",
    "100::1",
    "2002:7f00:1::",
    "2002:7f00::1",
    "2002:0a00::1",
    "2001:0000:0000:0000:0000:0000:80ff:fffe",
    "2001:0000::5601:5601",
    "0.0.0.0",
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of [
    "8.8.8.8",
    "1.1.1.1",
    "2606:4700:4700::1111",
    "64:ff9b::808:808",
    "0064:ff9b:0:0:0:0:0808:0808",
    "2002:0808:0808::1",
    "2001:0000:4136:e378:8000:63bf:f7f7:f7f7",
  ]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test("property: every IPv6 encoding of an embedded IPv4 matches isBlockedAddress(ipv4)", () => {
  // Deterministic PRNG covering private, link-local, loopback, CGNAT, and public IPv4s.
  let seed = 0x517cc1b7;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const hex = (word: number, pad: boolean, upper: boolean) => {
    const raw = word.toString(16);
    const padded = pad ? raw.padStart(4, "0") : raw;
    return upper ? padded.toUpperCase() : padded;
  };
  const formatWords = (words: number[], compress: boolean, pad: boolean, upper: boolean) => {
    if (!compress) return words.map((word) => hex(word, pad, upper)).join(":");
    let bestStart = -1;
    let bestLen = 0;
    for (let i = 0; i < 8;) {
      if (words[i] !== 0) {
        i++;
        continue;
      }
      let j = i;
      while (j < 8 && words[j] === 0) j++;
      if (j - i > bestLen) {
        bestStart = i;
        bestLen = j - i;
      }
      i = j;
    }
    if (bestLen < 2) return words.map((word) => hex(word, pad, upper)).join(":");
    const left = words
      .slice(0, bestStart)
      .map((word) => hex(word, pad, upper))
      .join(":");
    const right = words
      .slice(bestStart + bestLen)
      .map((word) => hex(word, pad, upper))
      .join(":");
    return `${left}::${right}`;
  };

  const samples: Array<[number, number, number, number]> = [
    [127, 0, 0, 1],
    [127, 0, 0, 0],
    [10, 0, 0, 0],
    [10, 255, 0, 1],
    [169, 254, 169, 254],
    [172, 16, 0, 1],
    [192, 168, 1, 1],
    [100, 64, 0, 1],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
    [8, 8, 8, 8],
    [1, 1, 1, 1],
    [93, 184, 216, 34],
  ];
  for (let i = 0; i < 80; i++) {
    samples.push([next() & 255, next() & 255, next() & 255, next() & 255]);
  }
  for (const [a, b, c, d] of samples) {
    const ipv4 = `${a}.${b}.${c}.${d}`;
    const expected = isBlockedAddress(ipv4);
    const hi = (a << 8) | b;
    const lo = (c << 8) | d;
    const families: number[][] = [
      [0, 0, 0, 0, 0, 0xffff, hi, lo], // IPv4-mapped
      [0, 0, 0, 0, 0, 0, hi, lo], // IPv4-compatible
      [0x0064, 0xff9b, 0, 0, 0, 0, hi, lo], // NAT64
      [0x2002, hi, lo, 0, 0, 0, 0, 1], // 6to4
      [0x2001, 0, 0x4136, 0xe378, 0x8000, 0x63bf, hi ^ 0xffff, lo ^ 0xffff], // Teredo
    ];
    for (const words of families) {
      for (const compress of [false, true]) {
        const encoded = formatWords(words, compress, (next() & 1) === 1, (next() & 1) === 1);
        assert.equal(isBlockedAddress(encoded), expected, `${encoded} (embedded ${ipv4})`);
      }
    }
    assert.equal(isBlockedAddress(`0:0:0:0:0:ffff:${ipv4}`), expected);
    assert.equal(isBlockedAddress(`0064:ff9b:0:0:0:0:${ipv4}`), expected);
    assert.equal(isBlockedAddress(`::${ipv4}`), expected);
  }
});

test("HTML converts with structure, resolved links, and safe code fences", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { Location: "/docs/page" });
        res.end("redirect body");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<html><head><title>t</title></head><body><script>steal()</script><h1>Title</h1>
      <ol><li>one</li><li>two</li></ol>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
      <pre><code>  keep
    \`\`\` indentation</code></pre>
      <a href="../other?a=1&amp;b=2">link</a><img src="pic.png" alt="pic"><p>bad &#1114112; entity</p></body></html>`);
    },
    async (base) => {
      const result = await registeredTool().execute("html", { url: `${base}/start` });
      const text = body(result);
      assert.equal(result.details.finalUrl, `${base}/docs/page`);
      assert.doesNotMatch(text, /steal/);
      assert.match(text, /# Title/);
      assert.match(text, /1\. one\n2\. two/);
      assert.match(text, /\| A \| B \|/);
      assert.match(text, /````\n  keep\n    ``` indentation\n````/);
      assert.match(text, new RegExp(`\\[link\\]\\(${base}/other\\?a=1&b=2\\)`));
      assert.match(text, new RegExp(`!\\[pic\\]\\(${base}/docs/pic.png\\)`));
    },
  );
});

test("non-HTML payloads are returned exactly, decoded with their declared charset", async () => {
  const json = '{"example":"<body>literal</body>","spaced":"a    b","entity":"&amp;"}';
  await withServer(
    (req, res) => {
      if (req.url === "/json") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(zlib.gzipSync(json));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=windows-1252" });
      res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x71, 0x94]));
    },
    async (base) => {
      assert.equal(body(await registeredTool().execute("json", { url: `${base}/json` })), json);
      assert.equal(body(await registeredTool().execute("latin", { url: `${base}/latin` })), "café \u201cq\u201d");
    },
  );
});

test("size limits stop transfers, and errors, timeouts, and cancellation surface", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/declared") {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(50 * 1024 * 1024) });
        res.write("x");
        return;
      }
      if (req.url === "/stream") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        const timer = setInterval(() => res.write("y".repeat(1024)), 1);
        res.on("close", () => clearInterval(timer));
        return;
      }
      if (req.url === "/fail") {
        res.writeHead(500, "Server Error", { "Content-Type": "text/plain" });
        res.end("failure");
        return;
      }
      // /hang never responds.
    },
    async (base) => {
      const tool = registeredTool();
      await assert.rejects(tool.execute("declared", { url: `${base}/declared`, maxBytes: 4096 }), /Response too large/);
      const streamed = await tool.execute("stream", { url: `${base}/stream`, maxBytes: 4096 });
      assert.equal(streamed.details.bytes, 4096);
      assert.equal(streamed.details.truncated, true);
      await assert.rejects(tool.execute("fail", { url: `${base}/fail` }), /HTTP 500 Server Error/);
      await assert.rejects(
        tool.execute("timeout", { url: `${base}/hang`, timeoutSeconds: 1 }),
        /timed out after 1 seconds/,
      );
      const controller = new AbortController();
      const pending = tool.execute("cancel", { url: `${base}/hang` }, controller.signal);
      setTimeout(() => controller.abort(new Error("cancelled by test")), 20);
      await assert.rejects(pending, /cancelled by test/);
    },
  );
});

test("large responses are head-truncated for model context and saved to a private temp file", async () => {
  const { readFileSync, rmSync } = await import("node:fs");
  const big = Array.from({ length: 3_000 }, (_, index) => `line ${index} ${"z".repeat(40)}`).join("\n");
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(big);
    },
    async (base) => {
      const result = await registeredTool().execute("big", { url: `${base}/big` });
      const text: string = result.content[0].text;
      assert.ok(Buffer.byteLength(text, "utf8") <= 50 * 1024, `${Buffer.byteLength(text, "utf8")} bytes`);
      assert.match(text, /Output truncated:.*Complete response saved to:/);
      assert.equal(result.details.truncated, true);
      assert.equal(typeof result.details.artifactPath, "string");
      try {
        assert.equal(readFileSync(result.details.artifactPath, "utf8"), big);
      } finally {
        rmSync(result.details.artifactPath, { force: true });
      }
    },
  );
});

test("primed http.globalAgent keep-alive socket on localhost does not bypass SSRF guard", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain", Connection: "keep-alive" });
    res.end("private-secret");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const previous = process.env[ALLOW_PRIVATE_ENV];
  try {
    // Prime http.globalAgent with an idle keep-alive socket to localhost:<port>.
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`http://localhost:${port}/prime`, { agent: http.globalAgent }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
    });
    delete process.env[ALLOW_PRIVATE_ENV];
    await assert.rejects(
      registeredTool().execute("ssrf-keepalive", { url: `http://localhost:${port}/secret` }),
      /local or private network address/,
    );
  } finally {
    if (previous === undefined) delete process.env[ALLOW_PRIVATE_ENV];
    else process.env[ALLOW_PRIVATE_ENV] = previous;
    http.globalAgent.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("decodeBody sniffs meta charset only for HTML, and htmlToMarkdown survives deep nesting", () => {
  const jsonBytes = Buffer.from('{"html":"<meta charset=windows-1252>","word":"café"}', "utf8");
  assert.equal(decodeBody(jsonBytes, "application/json"), '{"html":"<meta charset=windows-1252>","word":"café"}');
  assert.equal(decodeBody(jsonBytes, "text/markdown"), '{"html":"<meta charset=windows-1252>","word":"café"}');
  assert.equal(decodeBody(jsonBytes, "text/plain"), '{"html":"<meta charset=windows-1252>","word":"café"}');

  // Actual HTML (or HTML-sniffed text/plain) still honors <meta charset>.
  const htmlWin1252 = Buffer.concat([
    Buffer.from("<!doctype html><html><head><meta charset=windows-1252></head><body>", "ascii"),
    Buffer.from([0x63, 0x61, 0x66, 0xe9]),
    Buffer.from("</body></html>", "ascii"),
  ]);
  assert.match(decodeBody(htmlWin1252, "text/html"), /café/);
  assert.match(decodeBody(htmlWin1252, "text/plain"), /café/);

  // Deeply nested HTML falls back cleanly instead of throwing RangeError.
  const nested = `${"<div>".repeat(2000)}deep payload${"</div>".repeat(2000)}`;
  assert.match(htmlToMarkdown(nested, "https://example.com"), /deep payload/);
});

test("redirect cookie jar isolates hosts, enforces Secure on HTTP, and clears max-age=0", async () => {
  const seen: Array<{ path: string; cookie: string | undefined }> = [];
  await withServer(
    (req, res) => {
      seen.push({ path: req.url ?? "", cookie: req.headers.cookie });
      if (req.url === "/step1") {
        res.writeHead(302, {
          Location: "/step2",
          "Set-Cookie": ["sid=abc; Path=/", "sec=topsecret; Secure", "tmp=1"],
        });
        res.end();
        return;
      }
      if (req.url === "/step2") {
        const port = (req.socket.localPort ?? 0).toString();
        res.writeHead(302, {
          Location: `http://localhost:${port}/step3`,
          "Set-Cookie": ["tmp=gone; Max-Age=0"],
        });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    },
    async (base) => {
      const result = await registeredTool().execute("cookies", { url: `${base}/step1` });
      assert.equal(body(result), "ok");
      assert.equal(seen.length, 3);
      assert.equal(seen[1]!.path, "/step2");
      assert.match(seen[1]!.cookie ?? "", /\bsid=abc\b/);
      assert.match(seen[1]!.cookie ?? "", /\btmp=1\b/);
      assert.doesNotMatch(seen[1]!.cookie ?? "", /\bsec=/, "Secure cookies never travel over plain HTTP");
      assert.equal(seen[2]!.path, "/step3");
      assert.equal(seen[2]!.cookie, undefined, "cookies stay host-only across redirect hosts");
    },
  );
});

test("compressed responses reject oversized wire payloads", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Encoding": "gzip",
        "Content-Length": String(30 * 1024 * 1024),
      });
      res.write(zlib.gzipSync("x"));
    },
    async (base) => {
      await assert.rejects(
        registeredTool().execute("big-gz", { url: `${base}/big-gz`, maxBytes: 4096 }),
        /Response too large/,
      );
    },
  );
});
