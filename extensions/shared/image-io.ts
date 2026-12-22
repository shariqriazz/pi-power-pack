import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type Sharp = typeof import("sharp").default;
let sharpModule: Promise<Sharp> | undefined;

/** Lazily load sharp once per process so extensions without image traffic pay nothing at startup. */
export const loadSharp = (): Promise<Sharp> => (sharpModule ??= import("sharp").then((module) => module.default));

/** Inline image MIME types accepted across vision providers (gif may be animated). */
export const PROVIDER_FORMATS = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

export const baseMime = (mimeType: string): string => mimeType.split(";")[0]!.trim().toLowerCase();
export const canonicalMime = (mimeType: string): string => {
  const mime = baseMime(mimeType);
  return mime === "image/jpg" ? "image/jpeg" : mime;
};
export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

/** Width and height as displayed after EXIF orientation is applied. */
export function orientedSize(meta: {
  width?: number;
  height?: number;
  orientation?: number;
}): { width: number; height: number } | undefined {
  if (!meta.width || !meta.height) return undefined;
  const swapped = (meta.orientation ?? 1) >= 5;
  return swapped ? { width: meta.height, height: meta.width } : { width: meta.width, height: meta.height };
}

// --- Pi-compatible path resolution & bounded file reads ----------------------

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

function fileExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function expandHomeOrFileUrl(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
    return path.join(os.homedir(), input.slice(2));
  }
  if (/^file:\/\//.test(input)) {
    try {
      return fileURLToPath(input);
    } catch {
      return input;
    }
  }
  return input;
}

function normalizePathInput(input: string): string {
  let normalized = input.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  return expandHomeOrFileUrl(normalized);
}

/**
 * Resolve a user or tool file path relative to `cwd` using Pi 1.11.0's read-path rules:
 * exact written spelling first (preserving leading `@` and Unicode spaces), then
 * macOS screenshot variants and normalized-space / `@`-stripped fallbacks.
 */
export function resolveReadPath(filePath: string, cwd: string): string {
  const exactInput = expandHomeOrFileUrl(filePath);
  const exactResolved = path.isAbsolute(exactInput) ? path.resolve(exactInput) : path.resolve(cwd, exactInput);
  if (fileExists(exactResolved)) return exactResolved;

  const normalized = normalizePathInput(filePath);
  const resolved = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized);
  if (resolved !== exactResolved && fileExists(resolved)) return resolved;

  const amPmVariant = resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
  if (amPmVariant !== resolved && fileExists(amPmVariant)) return amPmVariant;

  const nfdVariant = resolved.normalize("NFD");
  if (nfdVariant !== resolved && fileExists(nfdVariant)) return nfdVariant;

  const curlyVariant = resolved.replace(/'/g, "\u2019");
  if (curlyVariant !== resolved && fileExists(curlyVariant)) return curlyVariant;

  const nfdCurlyVariant = nfdVariant.replace(/'/g, "\u2019");
  if (nfdCurlyVariant !== resolved && fileExists(nfdCurlyVariant)) return nfdCurlyVariant;

  return resolved;
}

export interface ReadFileCheckedOptions {
  /** Optional path validation run after verifying the target is a regular file and before checking size. */
  validateFile?: (resolvedPath: string) => void;
  /** Optional suffix appended when the file exceeds maxFileMB. */
  overLimitHint?: string;
}

/** Resolve with Pi's path rules, verify regular file and optional size limit, and read bytes. */
export function readFileChecked(
  cwd: string,
  requested: string,
  maxFileMB?: number,
  options?: ReadFileCheckedOptions,
): { file: string; bytes: Buffer; size: number } {
  const file = resolveReadPath(requested, cwd);
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
  options?.validateFile?.(file);
  if (maxFileMB && stat.size > maxFileMB * 1024 * 1024) {
    const suffix = options?.overLimitHint ? ` ${options.overLimitHint}` : "";
    throw new Error(
      `${path.basename(file)} is ${(stat.size / 1024 / 1024).toFixed(1)} MB, over the ${maxFileMB} MB limit.${suffix}`,
    );
  }
  return { file, bytes: fs.readFileSync(file), size: stat.size };
}

// --- Sharp-based oriented fitting with progressive step-down -----------------

export interface ImageLimits {
  maxWidth: number;
  maxHeight: number;
  maxBytes: number;
}

export interface FitImageOptions {
  /** Output family: "provider" (PNG if alpha fits, else JPEG) or "webp". Default "provider". */
  format?: "provider" | "webp";
  /** Known source MIME type for passthrough checks when format === "provider". */
  sourceMimeType?: string;
  /** Allow image/webp to pass through unchanged in "provider" mode when already within limits. Default false. */
  allowWebp?: boolean;
  /** Initial lossy quality (1-100). Defaults to 85 for JPEG and 80 for WebP. */
  quality?: number;
  /** Step down quality and dimensions if the first encode exceeds limits.maxBytes. Default true. */
  stepDown?: boolean;
  /** Exact initial dimensions (fit: "fill"), used when encoding from a higher-res original to match a resized copy. */
  exactSize?: { width: number; height: number };
}

export interface FittedImage {
  data: string;
  bytes: number;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  wasResized: boolean;
}

const STEP_QUALITIES = [85, 70, 55, 40] as const;
const MAX_SCALE_ROUNDS = 8;
const SCALE_FACTOR = 0.75;

function qualityLadder(initial: number, stepDown: boolean): number[] {
  const clamped = Math.min(100, Math.max(1, Math.round(initial)));
  if (!stepDown) return [clamped];
  return [clamped, ...STEP_QUALITIES.filter((q) => q < clamped)];
}

/**
 * Fit an image into `limits` (`maxWidth`, `maxHeight`, and strict `base64Length < maxBytes`)
 * with EXIF orientation baked into pixels and progressive quality/dimension step-down.
 * Returns `null` if the image still cannot fit under `limits.maxBytes`.
 */
export async function fitImage(
  bytes: Buffer,
  limits: ImageLimits,
  options: FitImageOptions = {},
): Promise<FittedImage | null> {
  const format = options.format ?? "provider";
  const stepDown = options.stepDown ?? true;
  const sharp = await loadSharp();
  const meta = await sharp(bytes).metadata();
  let orig = orientedSize(meta);
  if (!orig) {
    const raw = await sharp(bytes).rotate().raw().toBuffer({ resolveWithObject: true });
    orig = { width: raw.info.width, height: raw.info.height };
  }

  // Passthrough fast path: already in an allowed provider format, upright, within dimensions and byte cap.
  if (format === "provider" && !options.exactSize && options.sourceMimeType) {
    const mime = canonicalMime(options.sourceMimeType);
    const allowed = PROVIDER_FORMATS.has(mime) && (options.allowWebp === true || mime !== "image/webp");
    if (
      allowed &&
      (meta.orientation ?? 1) === 1 &&
      orig.width <= limits.maxWidth &&
      orig.height <= limits.maxHeight &&
      base64Length(bytes.length) < limits.maxBytes
    ) {
      return {
        data: bytes.toString("base64"),
        bytes: bytes.length,
        mimeType: mime,
        originalWidth: orig.width,
        originalHeight: orig.height,
        width: orig.width,
        height: orig.height,
        wasResized: false,
      };
    }
  }

  const hasAlpha = Boolean(meta.hasAlpha);
  const initialResize = options.exactSize
    ? { width: options.exactSize.width, height: options.exactSize.height, fit: "fill" as const }
    : { width: limits.maxWidth, height: limits.maxHeight, fit: "inside" as const, withoutEnlargement: true };

  const makeResult = (buf: Buffer, width: number, height: number, mimeType: string): FittedImage => ({
    data: buf.toString("base64"),
    bytes: buf.length,
    mimeType,
    originalWidth: orig.width,
    originalHeight: orig.height,
    width,
    height,
    wasResized: width !== orig.width || height !== orig.height,
  });

  // In provider mode, try lossless PNG first when the image has transparency.
  let round0Width: number | undefined;
  let round0Height: number | undefined;
  if (format === "provider" && hasAlpha) {
    const { data, info } = await sharp(bytes)
      .rotate()
      .resize(initialResize)
      .png()
      .toBuffer({ resolveWithObject: true });
    round0Width = info.width;
    round0Height = info.height;
    if (base64Length(data.length) < limits.maxBytes) {
      return makeResult(data, info.width, info.height, "image/png");
    }
    if (!stepDown) return null;
  }

  const initialQuality = options.quality ?? (format === "webp" ? 80 : 85);
  const qualities = qualityLadder(initialQuality, stepDown);
  const maxRounds = stepDown ? MAX_SCALE_ROUNDS : 1;
  let lastWidth = 0;
  let lastHeight = 0;

  for (let round = 0; round < maxRounds; round++) {
    let resizeOpts: import("sharp").ResizeOptions;
    if (round === 0) {
      resizeOpts = initialResize;
    } else {
      const baseW = round0Width ?? Math.min(orig.width, limits.maxWidth);
      const baseH = round0Height ?? Math.min(orig.height, limits.maxHeight);
      const scale = SCALE_FACTOR ** round;
      const w = Math.max(1, Math.round(baseW * scale));
      const h = Math.max(1, Math.round(baseH * scale));
      if (w === lastWidth && h === lastHeight) break;
      resizeOpts = { width: w, height: h, fit: "inside", withoutEnlargement: true };
    }

    for (const quality of qualities) {
      let pipeline = sharp(bytes).rotate().resize(resizeOpts);
      if (format === "webp") {
        const { data, info } = await pipeline.webp({ quality }).toBuffer({ resolveWithObject: true });
        if (round === 0 && round0Width === undefined) {
          round0Width = info.width;
          round0Height = info.height;
        }
        lastWidth = info.width;
        lastHeight = info.height;
        if (base64Length(data.length) < limits.maxBytes) {
          return makeResult(data, info.width, info.height, "image/webp");
        }
      } else {
        if (hasAlpha) pipeline = pipeline.flatten({ background: "#ffffff" });
        const { data, info } = await pipeline.jpeg({ quality }).toBuffer({ resolveWithObject: true });
        if (round === 0 && round0Width === undefined) {
          round0Width = info.width;
          round0Height = info.height;
        }
        lastWidth = info.width;
        lastHeight = info.height;
        if (base64Length(data.length) < limits.maxBytes) {
          return makeResult(data, info.width, info.height, "image/jpeg");
        }
      }
    }
    if (lastWidth <= 1 && lastHeight <= 1) break;
  }

  return null;
}
