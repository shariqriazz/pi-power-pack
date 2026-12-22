import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatDimensionNote, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  PROVIDER_FORMATS,
  base64Length,
  baseMime,
  fitImage,
  loadSharp,
  orientedSize,
  readFileChecked,
  type ImageLimits,
} from "../shared/image-io.ts";

/**
 * Re-encodes images as lossy WebP when they enter the conversation. Each image
 * is converted once, before it is stored, so earlier requests never change and
 * the prompt cache keeps working. Off unless enabled in webp-images.json.
 *
 * Some providers (xAI documents JPEG and PNG only) reject WebP, so requests to
 * models outside `webpModels` carry WebP images as JPEG or PNG instead. That
 * fallback runs even when conversion is off, because sessions keep their WebP
 * images and users can attach WebP files themselves.
 */

export interface WebpImagesConfig {
  enabled: boolean;
  /** WebP quality, 1-100. */
  quality: number;
  /** Case-insensitive substrings of "provider/model-id" for models that accept WebP. */
  webpModels: string[];
}

export const DEFAULT_CONFIG: WebpImagesConfig = {
  enabled: false,
  quality: 80,
  webpModels: ["claude", "gpt", "gemini"],
};

export function configPath(): string {
  return path.join(getAgentDir(), "webp-images.json");
}

function loadConfigWithError(file = configPath()): { config: WebpImagesConfig; error?: string } {
  try {
    if (!fs.existsSync(file)) return { config: { ...DEFAULT_CONFIG } };
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<WebpImagesConfig>;
    const quality =
      typeof raw.quality === "number" && Number.isFinite(raw.quality)
        ? Math.min(100, Math.max(1, Math.round(raw.quality)))
        : DEFAULT_CONFIG.quality;
    const webpModels = Array.isArray(raw.webpModels)
      ? raw.webpModels.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : DEFAULT_CONFIG.webpModels;
    return {
      config: { enabled: raw.enabled === true, quality, webpModels: webpModels.map((entry) => entry.trim()) },
    };
  } catch (error) {
    return {
      config: { ...DEFAULT_CONFIG },
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function loadConfig(file = configPath()): WebpImagesConfig {
  return loadConfigWithError(file).config;
}

/** Pi's built-in limits when the model catalog sets none (utils/image-resize-core.ts). */
const PI_DEFAULT_LIMITS: ImageLimits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 };
const IMAGE_FILE = /\.(png|jpe?g|webp|tiff?|avif|svg)$/i;
const SOURCE_MAX_FILE_MB = 50;
const FALLBACK_CACHE_ENTRIES = 256;
const FALLBACK_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function limitsFor(ctx: Pick<ExtensionContext, "model">): ImageLimits {
  const resize = ctx.model?.inputLimits?.images?.resize;
  return {
    maxWidth: resize?.maxWidth ?? PI_DEFAULT_LIMITS.maxWidth,
    maxHeight: resize?.maxHeight ?? PI_DEFAULT_LIMITS.maxHeight,
    maxBytes: resize?.maxBytes ?? PI_DEFAULT_LIMITS.maxBytes,
  };
}

export interface Converted {
  image: ImageContent;
  /** Pi's dimension note when this conversion shrank the image, so the model knows the original size. */
  note?: string;
}

/**
 * Convert one image to WebP. `source` is the original file behind a resized
 * copy, so the WebP is encoded from full-quality pixels at the copy's size.
 * Returns the block itself whenever conversion would not help or could make Pi
 * re-encode it: unsupported or animated input, a result that is not smaller,
 * or one over the model's limits.
 */
export async function convertImage(
  image: ImageContent,
  quality: number,
  limits: ImageLimits,
  source?: Buffer,
): Promise<Converted> {
  const unchanged = { image };
  const mime = baseMime(image.mimeType);
  if (mime === "image/gif") return unchanged;
  // TIFF, AVIF, SVG, and similar are rejected by providers and Pi cannot always convert them, so they are
  // converted whenever sharp can read them, even if the WebP is larger.
  const mustConvert = !PROVIDER_FORMATS.has(mime);
  const sharp = await loadSharp();
  const current = Buffer.from(image.data, "base64");
  const currentMeta = await sharp(current).metadata();
  if ((currentMeta.pages ?? 1) > 1) return unchanged;
  const currentSize = orientedSize(currentMeta);
  if (!currentSize) return unchanged;

  let useSource = false;
  if (source) {
    const sourceMeta = await sharp(source)
      .metadata()
      .catch(() => undefined);
    const sourceSize = sourceMeta && (sourceMeta.pages ?? 1) === 1 ? orientedSize(sourceMeta) : undefined;
    // Only a source with the copy's shape is the same picture; otherwise encode the copy itself.
    if (
      sourceSize &&
      Math.abs(sourceSize.width / sourceSize.height - currentSize.width / currentSize.height) <
        0.02 * (currentSize.width / currentSize.height)
    ) {
      useSource = true;
    }
  }

  const overLimits =
    currentSize.width > limits.maxWidth ||
    currentSize.height > limits.maxHeight ||
    base64Length(current.length) >= limits.maxBytes;

  // Already WebP within the limits: encoding it again would only lose quality.
  if (!useSource && mime === "image/webp" && !overLimits) {
    return unchanged;
  }

  const exactSize =
    useSource && currentSize.width <= limits.maxWidth && currentSize.height <= limits.maxHeight
      ? currentSize
      : undefined;
  const fitted = await fitImage(useSource ? source! : current, limits, {
    format: "webp",
    quality,
    stepDown: mustConvert || overLimits,
    exactSize,
  });
  if (!fitted) return unchanged;
  if (!mustConvert && !overLimits && fitted.bytes >= current.length) return unchanged;

  const converted: ImageContent = { type: "image", data: fitted.data, mimeType: "image/webp" };
  // Pi adds this note only when it resizes; an image shrunk here reaches Pi within its limits.
  const note =
    fitted.width !== currentSize.width || fitted.height !== currentSize.height
      ? formatDimensionNote({
          data: "",
          mimeType: "image/webp",
          originalWidth: currentSize.width,
          originalHeight: currentSize.height,
          width: fitted.width,
          height: fitted.height,
          wasResized: true,
        })
      : undefined;
  return note ? { image: converted, note } : { image: converted };
}

/** The original file behind a `read` or full `view_image` result, when it is an image file. */
function readSource(ctx: ExtensionContext, toolName: string, input: Record<string, unknown>): Buffer | undefined {
  const isRead = toolName === "read";
  const isFullView = toolName === "view_image" && !Array.isArray(input.region);
  if ((!isRead && !isFullView) || typeof input.path !== "string" || !IMAGE_FILE.test(input.path)) return undefined;
  try {
    return readFileChecked(ctx.cwd, input.path, SOURCE_MAX_FILE_MB).bytes;
  } catch {
    return undefined;
  }
}

export function acceptsWebp(model: { provider: string; id: string } | undefined, config: WebpImagesConfig): boolean {
  if (!model) return true;
  const name = `${model.provider}/${model.id}`.toLowerCase();
  return config.webpModels.some((entry) => name.includes(entry.toLowerCase()));
}

export default function webpImages(pi: ExtensionAPI) {
  const { config, error: configError } = loadConfigWithError();
  let configErrorNotified = false;
  let sharpFailed = false;
  // Deterministic per image and limit set, so repeated requests send identical bytes and keep the prompt cache.
  const fallbackCache = new Map<string, ImageContent>();
  let fallbackCacheBytes = 0;

  const reportFailure = (ctx: ExtensionContext, error: unknown, what: string) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/Cannot find (module|package)|Could not load the "sharp" module/i.test(message)) {
      if (sharpFailed) return;
      sharpFailed = true;
      if (ctx.hasUI)
        ctx.ui.notify(`WebP Images is inactive: the sharp image library could not load (${message}).`, "warning");
      return;
    }
    if (ctx.hasUI) ctx.ui.notify(`${what}: ${message}`, "warning");
  };

  const convertAll = (ctx: ExtensionContext, images: ImageContent[], source?: Buffer) => {
    const limits = limitsFor(ctx);
    return Promise.all(
      images.map((image): Promise<Converted> | Converted =>
        sharpFailed
          ? { image }
          : convertImage(image, config.quality, limits, source).catch((error: unknown) => {
              reportFailure(ctx, error, `Image kept as ${image.mimeType}`);
              return { image };
            }),
      ),
    );
  };

  const toProviderFormat = async (image: ImageContent, limits: ImageLimits): Promise<ImageContent> => {
    const key = `${createHash("sha256").update(image.data).digest("hex")}:${limits.maxWidth}x${limits.maxHeight}:${limits.maxBytes}`;
    const cached = fallbackCache.get(key);
    if (cached) return cached;
    const fitted = await fitImage(Buffer.from(image.data, "base64"), limits, {
      format: "provider",
      sourceMimeType: image.mimeType,
      allowWebp: false,
    });
    if (!fitted) {
      throw new Error(`WebP image could not be fitted under ${limits.maxBytes} bytes.`);
    }
    const converted: ImageContent = {
      type: "image",
      data: fitted.data,
      mimeType: fitted.mimeType,
    };
    const entryBytes = converted.data.length;
    if (entryBytes <= FALLBACK_CACHE_MAX_BYTES) {
      while (
        fallbackCache.size >= FALLBACK_CACHE_ENTRIES ||
        (fallbackCacheBytes + entryBytes > FALLBACK_CACHE_MAX_BYTES && fallbackCache.size > 0)
      ) {
        const oldestKey = fallbackCache.keys().next().value!;
        const oldest = fallbackCache.get(oldestKey);
        fallbackCache.delete(oldestKey);
        if (oldest) fallbackCacheBytes -= oldest.data.length;
      }
      fallbackCache.set(key, converted);
      fallbackCacheBytes += entryBytes;
    }
    return converted;
  };

  pi.on("session_start", (_event, ctx) => {
    fallbackCache.clear();
    fallbackCacheBytes = 0;
    if (configError && !configErrorNotified && ctx.hasUI) {
      configErrorNotified = true;
      ctx.ui.notify(`WebP Images: failed to parse ${configPath()} (${configError}); using defaults.`, "warning");
    }
  });

  pi.on("context", async (event, ctx) => {
    if (sharpFailed || acceptsWebp(ctx.model, config)) return undefined;
    const limits = limitsFor(ctx);
    let changed = false;
    const nextMessages = await Promise.all(
      event.messages.map(async (message) => {
        const content = (message as { content?: unknown }).content;
        if (!Array.isArray(content)) return message;
        let messageChanged = false;
        let nextContent: unknown[] | undefined;
        for (let index = 0; index < content.length; index++) {
          const block = content[index] as ImageContent;
          if (block?.type !== "image" || baseMime(block.mimeType) !== "image/webp") continue;
          try {
            const converted = await toProviderFormat(block, limits);
            if (!nextContent) nextContent = content.slice();
            nextContent[index] = converted;
            messageChanged = true;
          } catch (error) {
            reportFailure(ctx, error, "A WebP image could not be converted for this model");
          }
        }
        if (!messageChanged) return message;
        changed = true;
        return { ...message, content: nextContent } as typeof message;
      }),
    );
    return changed ? { messages: nextMessages } : undefined;
  });

  if (!config.enabled) return;

  pi.on("input", async (event, ctx) => {
    // Input Mode resends interrupting or follow-up input as an extension message, images included.
    if (!event.images?.length) return { action: "continue" };
    const results = await convertAll(ctx, event.images);
    if (results.every((result, index) => result.image === event.images![index])) return { action: "continue" };
    const notes = results.flatMap((result) => (result.note ? [result.note] : []));
    // Pi appends its own image notes to the prompt text the same way.
    return {
      action: "transform",
      text: notes.length ? `${event.text}\n\n${notes.join("\n")}` : event.text,
      images: results.map((result) => result.image),
    };
  });

  pi.on("tool_result", async (event, ctx) => {
    // Nested calls return to a script, not the conversation; the script's own result is converted.
    if (event.parentToolCallId) return undefined;
    // Keep view_image region crops lossless so small text/detail zoomed for inspection is not degraded.
    if (event.toolName === "view_image" && Array.isArray(event.input?.region)) return undefined;
    const images = event.content.filter((block): block is ImageContent => block.type === "image");
    if (images.length === 0) return undefined;
    // One read returns one image; its original file gives the cleanest encode.
    const source = images.length === 1 ? readSource(ctx, event.toolName, event.input) : undefined;
    const converted = await convertAll(ctx, images, source);
    if (converted.every((result, index) => result.image === images[index])) return undefined;
    const replacements = new Map(images.map((image, index) => [image, converted[index]!]));
    return {
      // Like Pi's own normalization, a resize note follows its image.
      content: event.content.flatMap((block) => {
        const result = block.type === "image" ? replacements.get(block) : undefined;
        if (!result) return [block];
        return result.note ? [result.image, { type: "text" as const, text: result.note }] : [result.image];
      }),
      // Only the encoding changed, so a structured result still matches; Pi drops it unless returned.
      ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
    };
  });
}
