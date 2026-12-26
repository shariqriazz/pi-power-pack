import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type CompactionThresholdMode = "percent" | "hard" | "hybrid";

export interface SmartCompactionConfig {
  version: 1;
  enabled: boolean;
  model: string; // "inherit" or "provider/model-id"
  thinkingLevel?: "inherit" | "off" | "low" | "medium" | "high" | "max";
  maxSummaryTokens?: number; // optional override; defaults to dynamic model maxTokens
  thresholdMode?: CompactionThresholdMode;
  thresholdPercent?: number;
  hardLimitTokens?: number;
  /** Optional ceiling on the estimated size of a request, for gateways that limit body size. */
  maxRequestBytes?: number;
  /** Budget in tokens for carrying the user's own messages verbatim across compactions (default 6000; 0 disables). */
  maxUserMessageTokens?: number;
  /**
   * Per-provider or per-model byte ceilings, for gateways that limit body size on some
   * upstreams only. Keys are either a bare provider id ("cliproxy-responses") or a
   * provider/model pattern ("cliproxy-responses/factory/*", where * matches anything).
   * A number sets the ceiling; null or 0 disables it, overriding broader rules.
   * The most specific match wins: exact provider/model, then the longest matching
   * pattern, then the bare provider, then the global maxRequestBytes.
   */
  maxRequestBytesByModel?: Record<string, number | null>;
}

export const DEFAULT_SMART_COMPACTION_CONFIG: SmartCompactionConfig = {
  version: 1,
  enabled: true,
  model: "inherit",
  thinkingLevel: "inherit",
  thresholdMode: "hybrid",
  thresholdPercent: 95,
  hardLimitTokens: 400_000,
};

export function compactionThresholdTokens(config: SmartCompactionConfig, contextWindow: number): number | undefined {
  const mode = config.thresholdMode ?? DEFAULT_SMART_COMPACTION_CONFIG.thresholdMode ?? "hybrid";
  const percent = config.thresholdPercent ?? DEFAULT_SMART_COMPACTION_CONFIG.thresholdPercent ?? 95;
  const hardLimit = config.hardLimitTokens ?? DEFAULT_SMART_COMPACTION_CONFIG.hardLimitTokens ?? 400_000;
  const percentLimit = contextWindow > 0 ? Math.floor(contextWindow * (percent / 100)) : undefined;
  if (mode === "percent") return percentLimit;
  if (mode === "hard") return hardLimit;
  return percentLimit === undefined ? hardLimit : Math.min(percentLimit, hardLimit);
}

/** Linear wildcard matcher supporting `*` (matches any sequence of characters, including `/`). */
function globMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let match = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      match = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

function normalizeByteCeiling(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * Effective request byte ceiling for one model. A `provider/model` exact key wins over
 * glob patterns (longest matching pattern first), which win over a bare provider key,
 * which wins over the global maxRequestBytes. A null or 0 value disables the ceiling,
 * including one a broader rule would have set.
 */
export function maxRequestBytesForModel(
  config: SmartCompactionConfig,
  providerId: string | undefined,
  modelId: string | undefined,
): number | undefined {
  const rules = config.maxRequestBytesByModel;
  const fallback = normalizeByteCeiling(config.maxRequestBytes);
  if (!rules || Array.isArray(rules) || !providerId || !modelId) return fallback;
  const normalizedProvider = providerId.toLowerCase();
  const normalizedModel = modelId.toLowerCase();
  const exactKey = `${normalizedProvider}/${normalizedModel}`;
  let exactMatch: { value: number | null } | undefined;
  let providerMatch: { value: number | null } | undefined;
  const globs = new Map<string, number | null>();
  for (const [key, value] of Object.entries(rules)) {
    const normalizedKey = key.trim().toLowerCase();
    if (!normalizedKey) continue;
    if (normalizedKey === exactKey) {
      exactMatch = { value };
      continue;
    }
    const slash = normalizedKey.indexOf("/");
    if (slash < 0) {
      if (normalizedKey === normalizedProvider) providerMatch = { value };
      continue;
    }
    if (normalizedKey.slice(0, slash) !== normalizedProvider) continue;
    const modelPattern = normalizedKey.slice(slash + 1);
    if (!modelPattern.includes("*")) continue;
    if (globMatches(modelPattern, normalizedModel)) {
      globs.set(normalizedKey, value);
    }
  }
  if (exactMatch) return normalizeByteCeiling(exactMatch.value);
  if (globs.size > 0) {
    const best = [...globs.entries()].sort((a, b) => b[0].length - a[0].length)[0]!;
    return normalizeByteCeiling(best[1]);
  }
  if (providerMatch) return normalizeByteCeiling(providerMatch.value);
  return fallback;
}

export function smartCompactionConfigPath(): string {
  return path.join(getAgentDir(), "smart-compaction.json");
}

export function loadSmartCompactionConfig(file = smartCompactionConfigPath()): SmartCompactionConfig {
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_SMART_COMPACTION_CONFIG };
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SmartCompactionConfig>;
    return {
      version: 1,
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SMART_COMPACTION_CONFIG.enabled,
      model:
        typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : DEFAULT_SMART_COMPACTION_CONFIG.model,
      thinkingLevel:
        raw.thinkingLevel && ["inherit", "off", "low", "medium", "high", "max"].includes(raw.thinkingLevel)
          ? (raw.thinkingLevel as SmartCompactionConfig["thinkingLevel"])
          : DEFAULT_SMART_COMPACTION_CONFIG.thinkingLevel,
      maxSummaryTokens:
        typeof raw.maxSummaryTokens === "number" && Number.isFinite(raw.maxSummaryTokens) && raw.maxSummaryTokens > 0
          ? raw.maxSummaryTokens
          : undefined,
      thresholdMode:
        raw.thresholdMode && ["percent", "hard", "hybrid"].includes(raw.thresholdMode)
          ? (raw.thresholdMode as CompactionThresholdMode)
          : DEFAULT_SMART_COMPACTION_CONFIG.thresholdMode,
      thresholdPercent:
        typeof raw.thresholdPercent === "number" &&
        Number.isFinite(raw.thresholdPercent) &&
        raw.thresholdPercent > 0 &&
        raw.thresholdPercent <= 100
          ? raw.thresholdPercent
          : DEFAULT_SMART_COMPACTION_CONFIG.thresholdPercent,
      hardLimitTokens:
        typeof raw.hardLimitTokens === "number" && Number.isFinite(raw.hardLimitTokens) && raw.hardLimitTokens > 0
          ? Math.floor(raw.hardLimitTokens)
          : DEFAULT_SMART_COMPACTION_CONFIG.hardLimitTokens,
      ...(typeof raw.maxRequestBytes === "number" && Number.isFinite(raw.maxRequestBytes) && raw.maxRequestBytes > 0
        ? { maxRequestBytes: Math.floor(raw.maxRequestBytes) }
        : {}),
      ...(typeof raw.maxUserMessageTokens === "number" &&
      Number.isFinite(raw.maxUserMessageTokens) &&
      raw.maxUserMessageTokens >= 0
        ? { maxUserMessageTokens: Math.floor(raw.maxUserMessageTokens) }
        : {}),
      ...(raw.maxRequestBytesByModel &&
      typeof raw.maxRequestBytesByModel === "object" &&
      !Array.isArray(raw.maxRequestBytesByModel)
        ? {
            maxRequestBytesByModel: Object.fromEntries(
              Object.entries(raw.maxRequestBytesByModel).filter(
                ([key, value]) =>
                  typeof key === "string" &&
                  key.trim().length > 0 &&
                  (value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0)),
              ),
            ),
          }
        : {}),
    };
  } catch {
    return { ...DEFAULT_SMART_COMPACTION_CONFIG };
  }
}

export function saveSmartCompactionConfig(config: SmartCompactionConfig, file = smartCompactionConfigPath()): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const document: SmartCompactionConfig = {
    version: 1,
    enabled: config.enabled,
    model: config.model || "inherit",
    thinkingLevel: config.thinkingLevel ?? "inherit",
    thresholdMode: config.thresholdMode ?? DEFAULT_SMART_COMPACTION_CONFIG.thresholdMode,
    thresholdPercent: config.thresholdPercent ?? DEFAULT_SMART_COMPACTION_CONFIG.thresholdPercent,
    hardLimitTokens: config.hardLimitTokens ?? DEFAULT_SMART_COMPACTION_CONFIG.hardLimitTokens,
    ...(typeof config.maxSummaryTokens === "number" && config.maxSummaryTokens > 0
      ? { maxSummaryTokens: config.maxSummaryTokens }
      : {}),
    ...(typeof config.maxRequestBytes === "number" && config.maxRequestBytes > 0
      ? { maxRequestBytes: config.maxRequestBytes }
      : {}),
    ...(typeof config.maxUserMessageTokens === "number" &&
    Number.isFinite(config.maxUserMessageTokens) &&
    config.maxUserMessageTokens >= 0
      ? { maxUserMessageTokens: Math.floor(config.maxUserMessageTokens) }
      : {}),
    ...(config.maxRequestBytesByModel && Object.keys(config.maxRequestBytesByModel).length > 0
      ? { maxRequestBytesByModel: config.maxRequestBytesByModel }
      : {}),
  };
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}
