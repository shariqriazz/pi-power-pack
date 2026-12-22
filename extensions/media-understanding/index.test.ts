import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import sharp from "sharp";
import mediaUnderstanding, { DEFAULT_CONFIG, loadConfig } from "./index.ts";

const PNG = { type: "image" as const, data: Buffer.from("fake-png").toString("base64"), mimeType: "image/png" };
const VISION = {
  provider: "vision",
  id: "flash",
  api: "openai-responses",
  input: ["text", "image"],
  reasoning: true,
  maxTokens: 8_000,
  cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5 },
};
const TEXT_ONLY = {
  provider: "text",
  id: "glm",
  api: "openai-responses",
  input: ["text"],
  reasoning: false,
  maxTokens: 8_000,
};

function withAgentDir(config: unknown, run: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-media-understanding-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    if (config !== undefined) fs.writeFileSync(path.join(dir, "media-understanding.json"), JSON.stringify(config));
    try {
      await run(dir);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness(
  reply: (prompt: string) => { text?: string; error?: string },
  model: object = VISION,
  cwd = process.cwd(),
  options?: { visionModel?: object; signal?: AbortSignal },
) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  const prompts: string[] = [];
  const sentImages: Array<{ data: string; mimeType: string }> = [];
  const notices: string[] = [];
  const recordedUsage: any[] = [];
  mediaUnderstanding({
    on: (name: string, handler: any) => hooks.set(name, handler),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    appendUsage: (record: any) => recordedUsage.push(record),
  } as never);
  const visionModel = options?.visionModel ?? VISION;
  const media = {
    ...VISION,
    provider: "media",
    id: "gemini",
    baseUrl: "http://proxy.test/v1/",
    thinkingLevelMap: { low: "minimal-ish" },
  };
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
    cwd,
    model,
    signal: options?.signal,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "vision" && id === "flash"
          ? visionModel
          : provider === "media" && id === "gemini"
            ? media
            : undefined,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret-key", headers: { "x-extra": "1" } }),
      streamSimple(_model: unknown, context: any, options: any) {
        prompts.push(`${options.reasoning}|${context.messages[0].content[0].text}`);
        sentImages.push(context.messages[0].content[1]);
        const result = reply(context.messages[0].content[0].text);
        return {
          result: async () =>
            result.error
              ? { stopReason: "error", errorMessage: result.error, content: [] }
              : {
                  stopReason: "stop",
                  content: [{ type: "text", text: result.text }],
                  usage: {
                    input: 100,
                    output: 25,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 125,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                },
        };
      },
    },
  };
  return { hooks, tools, prompts, sentImages, notices, recordedUsage, ctx };
}

test(
  "stays off by default, and each part turns on alone",
  withAgentDir(undefined, async (dir) => {
    assert.deepEqual(loadConfig(), DEFAULT_CONFIG);
    const off = harness(() => ({ text: "unused" }));
    assert.equal(off.hooks.size + off.tools.size, 0);

    fs.writeFileSync(
      path.join(dir, "media-understanding.json"),
      JSON.stringify({ video: { enabled: true, model: "media/gemini" } }),
    );
    assert.deepEqual([...harness(() => ({})).tools.keys()], ["ask_video"]);
    fs.writeFileSync(path.join(dir, "media-understanding.json"), JSON.stringify({ images: { enabled: true } }));
    assert.deepEqual([...harness(() => ({})).tools.keys()], ["view_image"], "ask_image needs a model");
    assert.doesNotMatch(
      harness(() => ({})).tools.get("view_image").description,
      /ask_image/,
      "no pointer to a missing tool",
    );
  }),
);

test(
  "always replaces tool-result images with a stored description and keeps failures as images",
  withAgentDir({ images: { enabled: true, model: "vision/flash", describeOnArrival: "always" } }, async (dir) => {
    let fail = false;
    const app = harness(() => (fail ? { error: "quota" } : { text: "A login form with the error: Invalid password." }));
    assert.deepEqual([...app.tools.keys()].sort(), ["ask_image", "view_image"]);
    assert.match(app.tools.get("view_image").description, /ask_image keeps the conversation smaller/);
    assert.match(app.tools.get("ask_image").description, /read text or check details; only the answer enters/);
    await app.hooks.get("input")!({ text: "check the login page", source: "interactive" }, app.ctx);
    const event = {
      toolName: "screenshot",
      toolCallId: "1",
      input: { url: "x" },
      content: [{ type: "text", text: "shot" }, PNG],
      structuredContent: { ok: true },
    };
    const result = await app.hooks.get("tool_result")!(event, app.ctx);
    assert.match(result.content[1].text, /Invalid password/);
    const saved = /saved at (\S+)\. Use/.exec(result.content[1].text)![1]!;
    assert.ok(saved.startsWith(dir) && fs.existsSync(saved));
    assert.deepEqual(result.structuredContent, { ok: true });
    assert.match(app.prompts[0]!, /^low\|.*screenshot tool.*check the login page/s);
    assert.equal(await app.hooks.get("tool_result")!({ ...event, toolName: "view_image" }, app.ctx), undefined);
    assert.equal(await app.hooks.get("tool_result")!({ ...event, parentToolCallId: "0" }, app.ctx), undefined);
    fail = true;
    assert.equal(await app.hooks.get("tool_result")!(event, app.ctx), undefined);
    assert.match(app.notices.at(-1)!, /Image left as is: quota/);
  }),
);

test(
  "auto describes only for models that cannot see images",
  withAgentDir({ images: { model: "vision/flash", describeOnArrival: "auto" } }, async () => {
    const message = { text: "what is this?", images: [PNG], source: "interactive" };
    const seeing = harness(() => ({ text: "A chart." }), VISION);
    assert.deepEqual(await seeing.hooks.get("input")!(message, seeing.ctx), { action: "continue" });
    const blind = harness(() => ({ text: "A bar chart of monthly revenue." }), TEXT_ONLY);
    const result = await blind.hooks.get("input")!(message, blind.ctx);
    assert.equal(result.action, "transform");
    assert.deepEqual(result.images, []);
    assert.match(result.text, /^what is this\?\n\n\[Image described by flash; saved at .*\]\nA bar chart/s);
    assert.doesNotMatch(result.text, /ask_image|view_image/, "descriptions name only tools that exist");
  }),
);

test(
  "view_image zooms at full resolution, caps repeats, and refuses for models that cannot see",
  withAgentDir({ images: { enabled: true, model: "vision/flash" }, maxViewsPerImage: 2 }, async (dir) => {
    const tightVision = {
      ...VISION,
      inputLimits: { images: { resize: { maxWidth: 200, maxHeight: 200, maxBytes: 1_000_000 } } },
    };
    fs.writeFileSync(
      path.join(dir, "shot.png"),
      await sharp({ create: { width: 320, height: 160, channels: 3, background: "#336699" } })
        .png()
        .toBuffer(),
    );
    const app = harness(() => ({ text: "unused" }), tightVision, dir, { visionModel: tightVision });
    const view = app.tools.get("view_image")!;
    const zoomed = await view.execute(
      "1",
      { path: "@shot.png", region: [20, 10, 140, 90] },
      undefined,
      undefined,
      app.ctx,
    );
    assert.match(zoomed.content[0].text, /Region 20,10 to 140,90 of the 320x160 original/);
    const crop = await sharp(Buffer.from(zoomed.content[1].data, "base64")).metadata();
    assert.deepEqual([crop.width, crop.height], [120, 80], "the crop keeps full resolution");

    for (const attempt of ["f1", "f2", "f3"]) {
      await assert.rejects(
        view.execute(attempt, { path: "shot.png", region: [500, 500, 600, 600] }, undefined, undefined, app.ctx),
        /outside the 320x160 image/,
        "a failed view does not count toward the cap",
      );
    }
    const full = await view.execute("2", { path: "shot.png" }, undefined, undefined, app.ctx);
    assert.match(full.content[0].text, /original 320x160, displayed at 200x100/);
    await view.execute("3", { path: "shot.png" }, undefined, undefined, app.ctx);
    await assert.rejects(
      view.execute("4", { path: "shot.png" }, undefined, undefined, app.ctx),
      /already shown 2 times/,
    );

    // A large original is fitted to the helper model's limits before it is sent.
    await app.tools
      .get("ask_image")!
      .execute("q", { path: "shot.png", question: "What color?" }, undefined, undefined, app.ctx);
    const sent = await sharp(Buffer.from(app.sentImages.at(-1)!.data, "base64")).metadata();
    assert.deepEqual([sent.width, sent.height], [200, 100]);

    // Formats providers reject reach the model as PNG/JPEG; unreadable files get a clear message.
    fs.writeFileSync(
      path.join(dir, "scan.tiff"),
      await sharp({ create: { width: 120, height: 80, channels: 3, background: "#ffffff" } })
        .tiff()
        .toBuffer(),
    );
    await app.tools.get("ask_image")!.execute("t", { path: "scan.tiff", question: "?" }, undefined, undefined, app.ctx);
    assert.match(app.sentImages.at(-1)!.mimeType, /^image\/(png|jpeg)$/);
    fs.writeFileSync(
      path.join(dir, "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18"/></svg>',
    );
    const svgView = await view.execute("s", { path: "icon.svg" }, undefined, undefined, app.ctx);
    assert.match(svgView.content[1].mimeType, /^image\/(png|jpeg)$/);
    fs.writeFileSync(path.join(dir, "photo.heic"), Buffer.from("not an image"));
    await assert.rejects(
      view.execute("h", { path: "photo.heic" }, undefined, undefined, app.ctx),
      /HEIC photos need converting/,
    );

    // Pi-compatible macOS screenshot narrow no-break space variant before AM/PM resolves cleanly.
    fs.copyFileSync(path.join(dir, "shot.png"), path.join(dir, "Screen 1.00\u202FPM.png"));
    const macApp = harness(() => ({ text: "unused" }), tightVision, dir);
    const macView = await macApp.tools
      .get("view_image")!
      .execute("mac", { path: "Screen 1.00 PM.png" }, undefined, undefined, macApp.ctx);
    assert.match(macView.content[0].text, /original 320x160, displayed at 200x100/);

    // When an image cannot fit under maxBytes, view_image throws instead of returning raw oversized bytes.
    const impossibleVision = {
      ...VISION,
      inputLimits: { images: { resize: { maxWidth: 200, maxHeight: 200, maxBytes: 100 } } },
    };
    const impossible = harness(() => ({ text: "unused" }), impossibleVision, dir);
    await assert.rejects(
      impossible.tools.get("view_image")!.execute("tiny", { path: "shot.png" }, undefined, undefined, impossible.ctx),
      /could not be fitted under/,
    );

    const blind = harness(() => ({ text: "unused" }), TEXT_ONLY, dir);
    await assert.rejects(
      blind.tools.get("view_image")!.execute("5", { path: "shot.png" }, undefined, undefined, blind.ctx),
      /cannot see images; use ask_image/,
    );
  }),
);

test(
  "ask_video sends the file as a Responses input_file with Pi's credentials and mapped effort",
  withAgentDir({ video: { enabled: true, model: "media/gemini", thinkingLevel: "low" }, maxFileMB: 1 }, async (dir) => {
    fs.writeFileSync(path.join(dir, "clip.mp4"), Buffer.from("fake-mp4"));
    fs.writeFileSync(path.join(dir, "clip.mkv"), Buffer.from("x"));
    fs.writeFileSync(path.join(dir, "big.mp4"), Buffer.alloc(2 * 1024 * 1024));
    const app = harness(() => ({}), VISION, dir);
    const tool = app.tools.get("ask_video")!;
    const originalFetch = globalThis.fetch;
    let request: { url: string; init: any } | undefined;
    globalThis.fetch = (async (url: string, init: any) => {
      request = { url, init };
      return new Response(
        JSON.stringify({
          output: [{ content: [{ type: "output_text", text: "A red square moves right." }] }],
          usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
        }),
      );
    }) as typeof fetch;
    try {
      const result = await tool.execute(
        "1",
        { path: "clip.mp4", question: "What moves?" },
        undefined,
        undefined,
        app.ctx,
      );
      assert.equal(result.content[0].text, "A red square moves right.");
      assert.equal(app.recordedUsage.length, 1);
      assert.equal(app.recordedUsage[0].kind, "media-understanding");
      assert.equal(app.recordedUsage[0].usage.totalTokens, 540);
      assert.equal(request!.url, "http://proxy.test/v1/responses");
      assert.equal(request!.init.headers.authorization, "Bearer secret-key");
      assert.equal(request!.init.headers["x-extra"], "1");
      const body = JSON.parse(request!.init.body);
      assert.equal(body.model, "gemini");
      assert.deepEqual(body.reasoning, { effort: "minimal-ish" });
      assert.deepEqual(body.input[0].content[1], {
        type: "input_file",
        filename: "clip.mp4",
        file_data: `data:video/mp4;base64,${Buffer.from("fake-mp4").toString("base64")}`,
      });
      await assert.rejects(
        tool.execute("2", { path: "clip.mkv", question: "?" }, undefined, undefined, app.ctx),
        /Unsupported video format "\.mkv"/,
      );
      await assert.rejects(
        tool.execute("2b", { path: "missing.mp4", question: "?" }, undefined, undefined, app.ctx),
        /File not found/,
      );
      await assert.rejects(
        tool.execute("3", { path: "big.mp4", question: "?" }, undefined, undefined, app.ctx),
        /over the 1 MB limit/,
      );

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: "too large" } }), { status: 413 })) as typeof fetch;
      await assert.rejects(
        tool.execute("4", { path: "clip.mp4", question: "?" }, undefined, undefined, app.ctx),
        /HTTP 413: too large/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  }),
);

test("cropImage extracts the exact displayed quadrant on EXIF-rotated images and clamps negative edges", async () => {
  const { cropImage } = await import("./index.ts");
  const sharp = (await import("sharp")).default;
  const w = 120;
  const h = 60;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      raw[idx] = x < w / 2 ? 250 : 10;
      raw[idx + 1] = y < h / 2 ? 250 : 10;
      raw[idx + 2] = 40;
    }
  }
  // EXIF orientation 6 rotates 90 degrees CW -> displayed 60x120; original bottom-left (R=250,G=10) moves to top-left.
  const exifJpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 98 })
    .toBuffer();
  const cropped = await cropImage(exifJpeg, [-5, -5, 20, 20]);
  assert.equal(cropped.width, 20);
  assert.equal(cropped.height, 20);
  assert.equal(cropped.note, "[Region 0,0 to 20,20 of the 60x120 original.]");
  const pixels = await sharp(Buffer.from(cropped.image.data, "base64")).raw().toBuffer();
  assert.ok(
    pixels[0]! > 200 && pixels[1]! < 40,
    `expected rotated top-left red pixel, got [${pixels[0]},${pixels[1]}]`,
  );
});

test("property: cropImage matches rotated pixels and clamps edges across all 8 EXIF orientations", async () => {
  const { cropImage } = await import("./index.ts");
  const w = 64;
  const h = 48;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      raw[idx] = x < w / 2 ? 240 : 20;
      raw[idx + 1] = y < h / 2 ? 240 : 20;
      raw[idx + 2] = x < w / 2 && y < h / 2 ? 220 : 40;
    }
  }
  for (let orientation = 1; orientation <= 8; orientation++) {
    const exifJpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .withMetadata({ orientation })
      .jpeg({ quality: 99 })
      .toBuffer();
    const expectedFull = await sharp(exifJpeg).rotate().raw().toBuffer({ resolveWithObject: true });
    const fw = expectedFull.info.width;
    const fh = expectedFull.info.height;
    const cropped = await cropImage(exifJpeg, [-10, -5, 20, 18]);
    assert.equal(cropped.width, 20, `orientation ${orientation}`);
    assert.equal(cropped.height, 18, `orientation ${orientation}`);
    assert.equal(cropped.note, `[Region 0,0 to 20,18 of the ${fw}x${fh} original.]`);
    const cropPixels = await sharp(Buffer.from(cropped.image.data, "base64")).raw().toBuffer();
    // Top-left pixel (0,0) matches sharp().rotate() reference.
    for (let c = 0; c < 3; c++) {
      assert.ok(
        Math.abs(cropPixels[c]! - expectedFull.data[c]!) <= 2,
        `orientation ${orientation} channel ${c}: ${cropPixels[c]} vs ${expectedFull.data[c]}`,
      );
    }
  }
});

test(
  "describeAll leaves store clean on failure/abort, refreshes mtime on hit, and returns cleanly on Escape abort",
  withAgentDir({ images: { enabled: true, model: "vision/flash", describeOnArrival: "always" } }, async (dir) => {
    const store = path.join(dir, "media-understanding");

    // Failed description must NOT leave an orphan file in store.
    const failing = harness(() => ({ error: "backend down" }), VISION, dir);
    const event = {
      toolName: "screenshot",
      toolCallId: "1",
      input: {},
      content: [PNG],
    };
    assert.equal(await failing.hooks.get("tool_result")!(event, failing.ctx), undefined);
    assert.equal(fs.existsSync(store), false, "failed description must not write to store");

    // Escape abort returns cleanly without throwing, notifying, or storing.
    const ac = new AbortController();
    ac.abort(new Error("aborted"));
    const aborted = harness(() => ({ text: "unused" }), VISION, dir, { signal: ac.signal });
    assert.equal(await aborted.hooks.get("tool_result")!(event, aborted.ctx), undefined);
    assert.deepEqual(
      await aborted.hooks.get("input")!({ text: "hi", images: [PNG], source: "interactive" }, aborted.ctx),
      { action: "continue" },
    );
    assert.equal(aborted.notices.length, 0);
    assert.equal(fs.existsSync(store), false);

    // Successful description stores image; subsequent hit refreshes mtime.
    const ok = harness(() => ({ text: "A button." }), VISION, dir);
    const res1 = await ok.hooks.get("tool_result")!(event, ok.ctx);
    const saved = /saved at (\S+)\. Use/.exec(res1.content[0].text)![1]!;
    const oldTime = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000);
    fs.utimesSync(saved, oldTime, oldTime);
    const beforeMtime = fs.statSync(saved).mtimeMs;
    await ok.hooks.get("tool_result")!(event, ok.ctx);
    const afterMtime = fs.statSync(saved).mtimeMs;
    assert.ok(afterMtime > beforeMtime + 1000, "hash hit should refresh mtime");
  }),
);

test(
  "ask_video surfaces HTTP-200 body.error/failed status and accounts cache_write_tokens",
  withAgentDir({ video: { enabled: true, model: "media/gemini" }, maxFileMB: 1 }, async (dir) => {
    fs.writeFileSync(path.join(dir, "clip.mp4"), Buffer.from("fake-mp4"));
    const app = harness(() => ({}), VISION, dir);
    const tool = app.tools.get("ask_video")!;
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            status: "failed",
            error: { message: "content filtered" },
            output: [],
          }),
          { status: 200 },
        )) as typeof fetch;
      await assert.rejects(
        tool.execute("e1", { path: "clip.mp4", question: "?" }, undefined, undefined, app.ctx),
        /The video model failed: content filtered/,
      );

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            output: [{ content: [{ type: "output_text", text: "Done." }] }],
            usage: {
              input_tokens: 1000,
              output_tokens: 50,
              total_tokens: 1050,
              input_tokens_details: { cached_tokens: 300, cache_write_tokens: 200 },
            },
          }),
          { status: 200 },
        )) as typeof fetch;
      await tool.execute("e2", { path: "clip.mp4", question: "?" }, undefined, undefined, app.ctx);
      const u = app.recordedUsage.at(-1).usage;
      assert.equal(u.input, 500);
      assert.equal(u.cacheRead, 300);
      assert.equal(u.cacheWrite, 200);
      assert.ok(u.cost.cacheWrite > 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }),
);

test(
  "invalid media-understanding.json notifies once on session_start",
  withAgentDir(undefined, (dir) => {
    fs.writeFileSync(path.join(dir, "media-understanding.json"), "{ invalid json");
    const app = harness(() => ({}));
    assert.equal(app.tools.size, 0);
    app.hooks.get("session_start")!({}, app.ctx);
    app.hooks.get("session_start")!({}, app.ctx);
    assert.equal(app.notices.length, 1);
    assert.match(app.notices[0]!, /failed to parse/);
  }),
);
