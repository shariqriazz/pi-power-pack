import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";

// Room for the artifact footer so returned tool text stays within Pi's limits.
const FOOTER_RESERVE_BYTES = 512;

export interface BoundToolOutputOptions {
  /** Directory under os.tmpdir(), e.g. "pi-web-fetch" or "pi-firecrawl". */
  dirName: string;
  /** Short operation prefix for the artifact filename. */
  operation: string;
  /** File extension without leading dot, e.g. "json" or "txt". */
  extension: string;
  /** Text returned to the model before truncation. */
  text: string;
  /** Full content to persist when truncated or forceArtifact is true. */
  serializeFull: () => string;
  /** Write the artifact even when text fits inside Pi's limits. */
  forceArtifact?: boolean;
  /** Label used in the footer notice, e.g. "Complete Firecrawl response" or "Complete response". */
  artifactLabel?: string;
}

async function ensurePrivateDir(dirName: string): Promise<string> {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const scoped = uid !== undefined ? `${dirName}-${uid}` : dirName;
  const dir = join(tmpdir(), scoped);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to write artifact into non-directory path: ${dir}`);
  }
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`Refusing to write artifact into directory owned by uid ${stat.uid}: ${dir}`);
  }
  if (uid !== undefined && (stat.mode & 0o777) !== 0o700) {
    await chmod(dir, 0o700);
  }
  return dir;
}

async function writeArtifact(options: BoundToolOutputOptions): Promise<string> {
  const dir = await ensurePrivateDir(options.dirName);
  const file = join(dir, `${options.operation}-${Date.now()}-${randomBytes(4).toString("hex")}.${options.extension}`);
  await writeFile(file, options.serializeFull(), { encoding: "utf8", mode: 0o600, flag: "wx" });
  return file;
}

/**
 * Truncate tool output to Pi's head limits and save the full payload to a private temp artifact
 * when truncated (or when forceArtifact is set).
 */
export async function boundToolOutput(
  options: BoundToolOutputOptions,
): Promise<{ text: string; artifactPath?: string }> {
  const bounded = truncateHead(options.text, {
    maxBytes: DEFAULT_MAX_BYTES - FOOTER_RESERVE_BYTES,
    maxLines: DEFAULT_MAX_LINES - 2,
  });
  if (!bounded.truncated && !options.forceArtifact) return { text: options.text };
  const label = options.artifactLabel ?? "Complete response";
  const artifactPath = await writeArtifact(options);
  if (!bounded.truncated) {
    return { text: `${options.text}\n\n[${label} saved to: ${artifactPath}]`, artifactPath };
  }
  return {
    text: `${bounded.content}\n\n[Output truncated: ${bounded.outputLines} of ${bounded.totalLines} lines (${formatSize(bounded.outputBytes)} of ${formatSize(bounded.totalBytes)}). ${label} saved to: ${artifactPath}]`,
    artifactPath,
  };
}
