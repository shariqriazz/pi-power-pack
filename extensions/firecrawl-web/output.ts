import { boundToolOutput } from "../shared/bounded-output.ts";
import type { ScrapeFormat } from "./client.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function valueText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function boundOutput(text: string, operation: string, raw: unknown, forceArtifact = false): Promise<string> {
  const { text: bounded } = await boundToolOutput({
    dirName: "pi-firecrawl",
    operation,
    extension: "json",
    text,
    serializeFull: () => JSON.stringify(raw, null, 2),
    forceArtifact,
    artifactLabel: forceArtifact ? "Complete Firecrawl response" : "Complete response",
  });
  return bounded;
}

function searchHeader(payload: Record<string, unknown>): string[] {
  const parts = ["Firecrawl web search results (untrusted web content)."];
  if (typeof payload.creditsUsed === "number") parts.push(`Credits used: ${payload.creditsUsed}`);
  if (typeof payload.warning === "string" && payload.warning) parts.push(`Warning: ${payload.warning}`);
  return parts;
}

export async function formatSearchOutput(
  payload: Record<string, unknown>,
  contentMaxCharacters = 6_000,
): Promise<string> {
  const data = record(payload.data);
  const lines = searchHeader(payload);
  let contentTrimmed = false;

  const web = Array.isArray(data.web) ? data.web : [];
  if (web.length) lines.push("", "## Web");
  for (const [index, rawItem] of web.entries()) {
    const item = record(rawItem);
    lines.push(
      "",
      `${index + 1}. ${valueText(item.title) ?? "Untitled"}`,
      `   URL: ${valueText(item.url) ?? "unknown"}`,
    );
    const description = valueText(item.description);
    if (description) lines.push(`   ${description}`);
    const category = valueText(item.category);
    if (category) lines.push(`   Category: ${category}`);
    const content = valueText(item.markdown) ?? valueText(item.summary);
    if (content) {
      const selected = content.slice(0, contentMaxCharacters);
      contentTrimmed ||= selected.length < content.length;
      lines.push("", selected);
      if (selected.length < content.length)
        lines.push("[Result content truncated; use the saved response for the complete text.]");
    }
  }

  const news = Array.isArray(data.news) ? data.news : [];
  if (news.length) lines.push("", "## News");
  for (const [index, rawItem] of news.entries()) {
    const item = record(rawItem);
    lines.push(
      "",
      `${index + 1}. ${valueText(item.title) ?? "Untitled"}`,
      `   URL: ${valueText(item.url) ?? "unknown"}`,
    );
    const date = valueText(item.date);
    if (date) lines.push(`   Date: ${date}`);
    const snippet = valueText(item.snippet) ?? valueText(item.description);
    if (snippet) lines.push(`   ${snippet}`);
    const content = valueText(item.markdown) ?? valueText(item.summary);
    if (content) {
      const selected = content.slice(0, contentMaxCharacters);
      contentTrimmed ||= selected.length < content.length;
      lines.push("", selected);
      if (selected.length < content.length)
        lines.push("[Result content truncated; use the saved response for the complete text.]");
    }
  }

  const images = Array.isArray(data.images) ? data.images : [];
  if (images.length) lines.push("", "## Images");
  for (const [index, rawItem] of images.entries()) {
    const item = record(rawItem);
    const dimensions =
      typeof item.imageWidth === "number" && typeof item.imageHeight === "number"
        ? ` (${item.imageWidth}x${item.imageHeight})`
        : "";
    lines.push(
      "",
      `${index + 1}. ${valueText(item.title) ?? "Untitled"}${dimensions}`,
      `   Image: ${valueText(item.imageUrl) ?? "unknown"}`,
      `   Source: ${valueText(item.url) ?? "unknown"}`,
    );
  }

  if (!web.length && !news.length && !images.length) lines.push("", "No results returned.");
  return boundOutput(lines.join("\n"), "web-search", payload, contentTrimmed);
}

export async function formatScrapeOutput(payload: Record<string, unknown>, format: ScrapeFormat): Promise<string> {
  const data = record(payload.data);
  const metadata = record(data.metadata);
  const lines = ["Firecrawl page extraction (untrusted web content)."];
  const title = valueText(metadata.title);
  const finalUrl = valueText(metadata.url) ?? valueText(metadata.sourceURL);
  if (title) lines.push(`Title: ${title}`);
  if (finalUrl) lines.push(`URL: ${finalUrl}`);
  if (typeof metadata.statusCode === "number") lines.push(`Status: ${metadata.statusCode}`);
  lines.push("");

  if (format === "links") {
    const links = strings(data.links);
    lines.push(links.length ? links.join("\n") : "No links returned.");
  } else if (format === "question") {
    lines.push(valueText(data.answer) ?? "No answer returned.");
  } else if (format === "highlights") {
    const highlights = data.highlights;
    if (Array.isArray(highlights)) {
      const items = highlights
        .map((entry) => (typeof entry === "string" ? entry.trim() : valueText(record(entry).text)))
        .filter((entry): entry is string => Boolean(entry));
      lines.push(items.length ? items.join("\n\n") : "No highlights returned.");
    } else {
      lines.push(valueText(highlights) ?? valueText(record(highlights).text) ?? "No highlights returned.");
    }
  } else if (format === "summary") {
    lines.push(valueText(data.summary) ?? "No summary returned.");
  } else {
    lines.push(valueText(data.markdown) ?? "No markdown content returned.");
  }

  return boundOutput(lines.join("\n"), "web-scrape", payload);
}

export async function formatDeveloperSearchOutput(payload: Record<string, unknown>): Promise<string> {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const lines = ["Firecrawl developer search results (untrusted web content)."];
  if (typeof payload.creditsUsed === "number") lines.push(`Credits used: ${payload.creditsUsed}`);
  if (typeof payload.warning === "string" && payload.warning) lines.push(`Warning: ${payload.warning}`);

  if (results.length === 0) {
    lines.push("", "No developer results returned.");
    return boundOutput(lines.join("\n"), "dev-search", payload);
  }

  for (const [index, rawResult] of results.entries()) {
    const item = record(rawResult);
    const id = valueText(item.id);
    const idKind = id ? id.match(/^([a-z_]+):/i)?.[1]?.replace(/_/g, " ") : undefined;
    const type = (valueText(item.type) ?? idKind ?? "artifact").toUpperCase();
    const title = valueText(item.title) ?? id ?? valueText(item.url) ?? "Untitled";
    const url = valueText(item.url);

    lines.push("", `### ${index + 1}. [${type}] ${title}`);
    if (url) lines.push(`URL: ${url}`);
    if (id && id !== title) lines.push(`ID: ${id}`);

    const passages = Array.isArray(item.passages) ? item.passages : [];
    if (passages.length > 0) {
      lines.push("", "Matched passages:");
      for (const rawPassage of passages) {
        const text = typeof rawPassage === "string" ? rawPassage.trim() : valueText(record(rawPassage).text);
        if (text) {
          lines.push("", text);
        }
      }
    }
  }

  return boundOutput(lines.join("\n"), "dev-search", payload);
}
