import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import sharp from "sharp";
import webpImages, { DEFAULT_CONFIG, acceptsWebp, convertImage, loadConfig } from "./index.ts";

const noise = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } },
  });
// A compressible picture with gradients, shapes, and text, closer to a screenshot or photo than noise.
const scene = (width: number, height: number) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
        `<defs><linearGradient id="g"><stop offset="0" stop-color="#1e3a8a"/><stop offset="1" stop-color="#f59e0b"/></linearGradient></defs>` +
        `<rect width="100%" height="100%" fill="url(#g)"/><circle cx="30%" cy="40%" r="20%" fill="#10b981"/>` +
        `<text x="10" y="60" font-size="48" fill="white">Invalid password</text></svg>`,
    ),
  );
const block = (bytes: Buffer, mimeType: string) => ({
  type: "image" as const,
  data: bytes.toString("base64"),
  mimeType,
});
const size = async (image: { data: string }) => {
  const meta = await sharp(Buffer.from(image.data, "base64")).metadata();
  return { width: meta.width, height: meta.height, format: meta.format };
};

function withAgentDir(config: unknown, run: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-webp-images-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    if (config !== undefined) fs.writeFileSync(path.join(dir, "webp-images.json"), JSON.stringify(config));
    try {
      await run(dir);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness(model?: object, cwd = process.cwd()) {
  const hooks = new Map<string, (...args: any[]) => any>();
  const notices: string[] = [];
  webpImages({ on: (name: string, handler: any) => hooks.set(name, handler) } as never);
  const ctx = { hasUI: true, ui: { notify: (message: string) => notices.push(message) }, cwd, model };
  return { hooks, notices, ctx };
}

test(
  "is off by default and then only keeps WebP images working for models that reject them",
  withAgentDir(undefined, () => {
    assert.deepEqual(loadConfig(), DEFAULT_CONFIG);
    const app = harness();
    assert.deepEqual([...app.hooks.keys()], ["session_start", "context"]);
    assert.equal(acceptsWebp({ provider: "cliproxy-responses", id: "factory/claude-haiku-5-5" }, DEFAULT_CONFIG), true);
    assert.equal(acceptsWebp({ provider: "cliproxy-responses", id: "xai/grok-4.7" }, DEFAULT_CONFIG), false);
  }),
);

test(
  "converts tool-result images to smaller WebP and keeps GIFs and structured results",
  withAgentDir({ enabled: true }, async () => {
    const app = harness();
    const png = await noise(1200, 800).png().toBuffer();
    const gif = await noise(40, 40).gif().toBuffer();
    const event = {
      toolName: "screenshot",
      toolCallId: "1",
      input: {},
      content: [{ type: "text", text: "shot" }, block(png, "image/png"), block(gif, "image/gif")],
      structuredContent: { ok: true },
    };
    const result = await app.hooks.get("tool_result")!(event, app.ctx);
    assert.equal(result.content[1].mimeType, "image/webp");
    assert.ok(Buffer.from(result.content[1].data, "base64").length < png.length);
    assert.deepEqual(await size(result.content[1]), { width: 1200, height: 800, format: "webp" });
    assert.equal(result.content[2], event.content[2], "GIFs may be animated, so they stay as they are");
    assert.deepEqual(result.structuredContent, { ok: true });
    assert.equal(await app.hooks.get("tool_result")!({ ...event, parentToolCallId: "0" }, app.ctx), undefined);
  }),
);

test(
  "re-encodes a read image from its original file, honoring EXIF rotation, and ignores a mismatched file",
  withAgentDir({ enabled: true }, async (dir) => {
    // Stored 800x600 with orientation 6, so it displays as 600x800, like a phone photo.
    const photo = await scene(800, 600).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
    fs.writeFileSync(path.join(dir, "photo.jpg"), photo);
    const piCopy = await sharp(photo).rotate().resize(300, 400).jpeg({ quality: 80 }).toBuffer();
    const app = harness(undefined, dir);
    const read = (file: string) =>
      app.hooks.get("tool_result")!(
        { toolName: "read", toolCallId: "2", input: { path: file }, content: [block(piCopy, "image/jpeg")] },
        app.ctx,
      );
    const result = await read("photo.jpg");
    assert.deepEqual(await size(result.content[0]), { width: 300, height: 400, format: "webp" });

    fs.writeFileSync(path.join(dir, "wide.png"), await scene(1000, 200).png().toBuffer());
    const mismatched = await read("wide.png");
    assert.deepEqual(await size(mismatched.content[0]), { width: 300, height: 400, format: "webp" });
  }),
);

test(
  "fits attachments to the model's image limits and leaves animated images alone",
  withAgentDir({ enabled: true }, async () => {
    const app = harness({
      provider: "p",
      id: "claude",
      inputLimits: { images: { resize: { maxWidth: 500, maxHeight: 500 } } },
    });
    const attached = block(await noise(1200, 800).png().toBuffer(), "image/png");
    const frames = await Promise.all([noise(64, 64).png().toBuffer(), noise(64, 64).png().toBuffer()]);
    const animated = block(
      await sharp(frames, { join: { animated: true } })
        .webp()
        .toBuffer(),
      "image/webp",
    );
    const result = await app.hooks.get("input")!(
      { text: "look", images: [attached, animated], source: "interactive" },
      app.ctx,
    );
    assert.equal(result.action, "transform");
    assert.deepEqual(await size(result.images[0]), { width: 500, height: 333, format: "webp" });
    assert.equal(result.images[1], animated);
    assert.equal(
      result.text,
      "look\n\n[Image: original 1200x800, displayed at 500x333. Multiply coordinates by 2.40 to map to original image.]",
    );

    const shot = await app.hooks.get("tool_result")!(
      { toolName: "screenshot", toolCallId: "3", input: {}, content: [attached] },
      app.ctx,
    );
    assert.equal(shot.content[0].mimeType, "image/webp");
    assert.match(
      shot.content[1].text,
      /^\[Image: original 1200x800, displayed at 500x333\./,
      "the resize note follows its image",
    );
    // view_image region zoom crops stay lossless PNG instead of being re-encoded as lossy WebP.
    const zoomed = await app.hooks.get("tool_result")!(
      {
        toolName: "view_image",
        toolCallId: "3b",
        input: { path: "shot.png", region: [0, 0, 200, 200] },
        content: [attached],
      },
      app.ctx,
    );
    assert.equal(zoomed, undefined);
    // Providers reject SVG and Pi cannot convert it, so it becomes WebP even though the SVG is smaller.
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="red"/></svg>',
    );
    const fromSvg = await app.hooks.get("input")!(
      { text: "logo", images: [block(svg, "image/svg+xml")], source: "interactive" },
      app.ctx,
    );
    assert.deepEqual(await size(fromSvg.images[0]), { width: 120, height: 60, format: "webp" });

    // Input Mode resends interrupting input as an extension message; its images are converted too.
    const resent = await app.hooks.get("input")!({ text: "x", images: [attached], source: "extension" }, app.ctx);
    assert.equal(resent.images[0].mimeType, "image/webp");
    // A WebP already within the limits is left alone instead of losing quality to a second encode.
    assert.deepEqual(
      await app.hooks.get("input")!({ text: "x", images: [resent.images[0]], source: "interactive" }, app.ctx),
      {
        action: "continue",
      },
    );
  }),
);

test(
  "sends WebP as identical JPEG or PNG bytes to models outside webpModels",
  withAgentDir(undefined, async () => {
    const opaque = block(await noise(200, 100).webp().toBuffer(), "image/webp");
    const transparent = block(
      await sharp({ create: { width: 50, height: 50, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } })
        .webp()
        .toBuffer(),
      "image/webp",
    );
    const messages = () => [
      { role: "user", content: [{ type: "text", text: "hi" }, opaque] },
      { role: "toolResult", content: [transparent] },
    ];
    const grok = harness({ provider: "cliproxy-responses", id: "xai/grok-4.7" });
    const first = await grok.hooks.get("context")!({ messages: messages() }, grok.ctx);
    assert.equal(first.messages[0].content[1].mimeType, "image/jpeg");
    assert.equal(first.messages[1].content[0].mimeType, "image/png", "transparency needs PNG");
    const second = await grok.hooks.get("context")!({ messages: messages() }, grok.ctx);
    assert.equal(second.messages[0].content[1].data, first.messages[0].content[1].data, "stable bytes keep the cache");

    const claude = harness({ provider: "cliproxy-responses", id: "factory/claude-opus-5-5" });
    assert.equal(await claude.hooks.get("context")!({ messages: messages() }, claude.ctx), undefined);
  }),
);

test(
  "context clones modified messages immutably, respects EXIF orientation, and bounds RGBA PNG fallback under maxBytes",
  withAgentDir(undefined, async () => {
    // 1. Immutable message cloning: original message and content array remain untouched.
    const opaque = block(await noise(120, 80).webp().toBuffer(), "image/webp");
    const origContent = [{ type: "text", text: "hi" }, opaque];
    const origMessage = { role: "user", content: origContent };
    const origMessages = [origMessage];
    const grok = harness({
      provider: "cliproxy-responses",
      id: "xai/grok-4.7",
      inputLimits: { images: { resize: { maxWidth: 400, maxHeight: 400, maxBytes: 40_000 } } },
    });
    const res = await grok.hooks.get("context")!({ messages: origMessages }, grok.ctx);
    assert.notEqual(res.messages[0], origMessage, "modified message must be cloned");
    assert.notEqual(res.messages[0].content, origContent, "modified content array must be cloned");
    assert.equal(origContent[1], opaque, "original block must not be mutated in place");
    assert.equal(res.messages[0].content[1].mimeType, "image/jpeg");

    // 2. EXIF orientation-6 WebP (raw 120x60 -> displayed 60x120) is rotated upright in fallback.
    const orient6Webp = block(
      await scene(120, 60).withMetadata({ orientation: 6 }).webp({ quality: 85 }).toBuffer(),
      "image/webp",
    );
    const orientRes = await grok.hooks.get("context")!(
      { messages: [{ role: "user", content: [orient6Webp] }] },
      grok.ctx,
    );
    const orientMeta = await sharp(Buffer.from(orientRes.messages[0].content[0].data, "base64")).metadata();
    assert.equal(orientMeta.width, 60);
    assert.equal(orientMeta.height, 120);
    assert.ok((orientMeta.orientation ?? 1) === 1, "orientation should be baked into upright pixels");

    // 3. Noisy RGBA WebP whose PNG exceeds tight maxBytes falls back to flattened JPEG strictly < maxBytes.
    const rgbaNoise = await sharp({
      create: {
        width: 320,
        height: 320,
        channels: 4,
        background: { r: 128, g: 128, b: 128, alpha: 0.7 },
        noise: { type: "gaussian", mean: 128, sigma: 60 },
      },
    })
      .webp({ quality: 90 })
      .toBuffer();
    const tightLimit = 25_000;
    const tightGrok = harness({
      provider: "cliproxy-responses",
      id: "xai/grok-4.7",
      inputLimits: { images: { resize: { maxWidth: 320, maxHeight: 320, maxBytes: tightLimit } } },
    });
    const boundedRes = await tightGrok.hooks.get("context")!(
      { messages: [{ role: "user", content: [block(rgbaNoise, "image/webp")] }] },
      tightGrok.ctx,
    );
    const outBlock = boundedRes.messages[0].content[0];
    assert.equal(outBlock.mimeType, "image/jpeg");
    assert.ok(outBlock.data.length < tightLimit, `${outBlock.data.length} must be < ${tightLimit}`);

    // session_start clears fallbackCache without error.
    tightGrok.hooks.get("session_start")!({}, tightGrok.ctx);
  }),
);

test(
  "property: convertImage enforces tight maxBytes on mustConvert TIFF, oversized WebP, and all 8 EXIF orientations",
  withAgentDir({ enabled: true }, async (dir) => {
    // 1. mustConvert TIFF under tight maxBytes steps down instead of returning unconverted TIFF.
    const noisyTiff = await noise(300, 200).tiff().toBuffer();
    const tightLimits = { maxWidth: 300, maxHeight: 200, maxBytes: 20_000 };
    const convertedTiff = await convertImage(block(noisyTiff, "image/tiff"), 90, tightLimits);
    assert.equal(convertedTiff.image.mimeType, "image/webp");
    assert.ok(
      convertedTiff.image.data.length < tightLimits.maxBytes,
      `${convertedTiff.image.data.length} must be < ${tightLimits.maxBytes}`,
    );

    // 2. Oversized already-WebP exceeding maxBytes is stepped down rather than returned unchanged.
    const bigWebp = await noise(300, 200).webp({ quality: 95 }).toBuffer();
    const oversizedLimit = { maxWidth: 300, maxHeight: 200, maxBytes: Math.floor(bigWebp.length * 0.8) };
    const shrunkWebp = await convertImage(block(bigWebp, "image/webp"), 90, oversizedLimit);
    assert.equal(shrunkWebp.image.mimeType, "image/webp");
    assert.ok(
      shrunkWebp.image.data.length < oversizedLimit.maxBytes,
      `${shrunkWebp.image.data.length} must be < ${oversizedLimit.maxBytes}`,
    );

    // 3. All 8 EXIF orientations convert upright within limits.
    const base = await scene(100, 60).jpeg({ quality: 90 }).toBuffer();
    for (let orientation = 1; orientation <= 8; orientation++) {
      const oriented = await sharp(base).withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer();
      const expected = orientation >= 5 ? { width: 60, height: 100 } : { width: 100, height: 60 };
      const out = await convertImage(block(oriented, "image/jpeg"), 80, {
        maxWidth: 200,
        maxHeight: 200,
        maxBytes: 200_000,
      });
      const meta = await sharp(Buffer.from(out.image.data, "base64")).metadata();
      assert.deepEqual({ width: meta.width, height: meta.height }, expected, `orientation ${orientation}`);
      assert.ok((meta.orientation ?? 1) === 1, `orientation ${orientation} baked upright`);
    }

    // 4. Full view_image (without region) uses original source file (with @ prefix) to avoid double-lossy encode.
    const origPng = await scene(200, 100).png().toBuffer();
    fs.writeFileSync(path.join(dir, "diagram.png"), origPng);
    const jpegCopy = await sharp(origPng).jpeg({ quality: 50 }).toBuffer();
    const app = harness(undefined, dir);
    const fullView = await app.hooks.get("tool_result")!(
      {
        toolName: "view_image",
        toolCallId: "v1",
        input: { path: "@diagram.png" },
        content: [block(jpegCopy, "image/jpeg")],
      },
      app.ctx,
    );
    assert.equal(fullView.content[0].mimeType, "image/webp");
    assert.deepEqual(await size(fullView.content[0]), { width: 200, height: 100, format: "webp" });
  }),
);

test(
  "invalid webp-images.json notifies once on session_start",
  withAgentDir(undefined, (dir) => {
    fs.writeFileSync(path.join(dir, "webp-images.json"), "{ invalid");
    const app = harness();
    app.hooks.get("session_start")!({}, app.ctx);
    app.hooks.get("session_start")!({}, app.ctx);
    assert.equal(app.notices.length, 1);
    assert.match(app.notices[0]!, /failed to parse/);
  }),
);
