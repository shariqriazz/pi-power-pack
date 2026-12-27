# Changelog

## [0.14.1] - 2026-12-27

- Smart Compaction — carry long user requests whole: `formatUserMessages` now keeps every message whole whenever the block fits `maxUserMessageTokens`, and otherwise binary-searches the largest per-message cap (down to the 500-character floor) so only the longest messages shrink; `carriedUserMessages` resolves the closing tag from the end so quoted `<user-messages>` tags in prose cannot hide the real block.
- Smart Compaction — shell workdir & multi-repo Git discovery: `extractWorkDirs` now expands `~`/`$HOME`/`${HOME}`, resolves relative paths against the tool or session directory, tracks multi-line commands, `pushd`/`popd`, `git -C`, and `( ... )` subshells, and skips `cd` inside quotes, `#` comments, and heredocs; `getSessionGitState` checks up to 24 candidate workdirs and prioritizes repositories with uncommitted changes before applying the extra-repo cap.
- Smart Compaction — clean protected facts: `extractProtectedFacts` now excludes synthetic/injected user messages and strips host wrapper blocks (`<skill>`, `<chat-history-summary>`, `<paseo-system>`, `<subagent_instructions>`) via `cleanUserMessageText` so injected URLs and IDs are not forced into summaries.

## [0.14.0] - 2026-12-26

- Smart Compaction — carried user messages: rebuilds the user's own typed messages verbatim from the active branch up to `firstKeptEntryId` and appends them outside model prose in `<user-messages>` (default `maxUserMessageTokens: 6000`, configurable via `/smart-compaction user-messages <tokens|off>`). Mechanically shortens long pastes before dropping oldest messages after the first, merges duplicates, escapes markup, honors `context_edit`, excludes synthetic/injected messages and host wrappers (`<skill>`, `<chat-history-summary>`, `<paseo-system>`, `<subagent_instructions>`), unwraps Paseo `<spoken-input>` without leaking transient speak-tool `<instruction>` tags, strips `<user-messages>` from `<previous-summary>`, and tightens standing-instruction and epistemic directives.
- Smart Compaction — cached prefix, multi-repo Git state & retry hardening: restores captured agent-request prefix fields (`tools`, `system`, `instructions`, `systemInstruction`, leading `system`/`developer` items, and Google Gemini `contents`/`config` payloads) before verifying conversation turns verbatim; skips leading empty error assistant messages in `keptStart`; discovers Git worktree state across worked-in repositories when the session directory is not a repo (with `diff --stat` when truncated); and guards rejected compaction requests against per-turn retries on synchronous throws or `session_compact_failed`.
- Subagents & Fusion — `cascade` strategy & sharper reviewer: adds `fusionStrategy` (`cascade` default, `delegate` available via `subagents.json`, `/fusion cascade|delegate|strategy`, and `/subagents fusion cascade|delegate`) with static cache-stable lead guidance per strategy, updates `skills/fusion/SKILL.md`, and sharpens `reviewer` to trace every explicit requirement first and end with `Not verified:`.

## [0.13.1] - 2026-12-22

- Dependencies: update `sharp` to `^0.35.6`, `node-html-parser` to `^9.0.22`, and development/peer targets to Pi 1.11.0 (`@earendil-works/pi-*` `^1.11.0`), `typebox` `^1.4.12`, `typescript` `^7.1.2`, and `@types/node` `^26.6.12`.
- Image IO: try the exact written file path first (preserving leading `@` and Unicode spaces) before macOS/normalized fallbacks, matching Pi 1.11.0's `read` path rules.

## [0.13.0] - 2026-12-22

- Paseo compatibility tool rename: renamed Background Terminals tools to `bg_start_terminal`, `bg_read_terminal`, `bg_write_terminal`, `bg_list_terminals`, and `bg_stop_terminal`, and Subagents tools to `spawn_subagent`, `wait_subagent`, `check_subagent`, `close_subagent`, `list_subagents`, `list_subagent_profiles`, `send_subagent_message`, `apply_subagent_changes`, and `reply_subagent_question` (keeping `task` and child bridge tools unchanged) so zero tools collide with Paseo's 45 native tools.
- Abort & settlement lifecycle: `settlementDelivery` no longer launches new LLM turns inside `session.abort()` on `agent_settled({ aborted: true })`, clears abandoned holds on abort, and checks `ctx.isIdle()` before flushing; `input-mode` clears pending interrupts on session switch/fork/tree, ignores slash commands, and coordinates redirects with `goal` so `interrupt` mode no longer pauses active Goals; `/exit` aborts streaming runs before shutting down to match `/quit`.
- Web & Media security and reliability: `web_fetch` passes `agent: false` per hop so Node keep-alive pools never bypass `guardedLookup` SSRF checks, gates `<meta charset>` sniffing to HTML, caps compressed wire bytes, and guards deep HTML nesting; `firecrawl-web` retries transient 502/503/504/429 HTML responses before JSON parsing and improves `.env`/secret redaction; `media-understanding` and `webp-images` share `extensions/shared/image-io.ts` (`sharp`-based oriented resizing, Pi-compatible bounded file reads, immutable message cloning, bounded RGBA PNG/JPEG fallback with 64 MiB cache cap, post-success image storage, and malformed config warnings).
- Smart Compaction: enforces `maxRequestBytes` in `context_with_system` after `webp-images` expansion, keeps local validation errors out of `isFatalCompactionError` so deterministic identifier repair runs reliably, fixes `transcriptBudgetBytes` prompt-overhead double-subtraction, resolves `maxRequestBytesByModel` per session vs `/compaction-model`, returns `{ cancel: true }` on abort, avoids per-turn `JSON.stringify` when uncapped, and shows effective ceilings and last cache status in `/smart-compaction`.
- Subagents & Fusion: fixes `spawnBatch` sibling leaks on early rejection, closed live sessions wedging Fusion reuse/`resume_from`, `cancel()` deadlock on rejecting `interrupt()`, stale `pendingQuestions` hijacking `wait_subagent`, preflight `send()` races and handled-command hangs, process-runtime tool-timeout settlement, `answerUi()` JSON parse crashes (with per-spawn bridge nonce and allowlist checks), `dispose()` escalation within `STOP_TIMEOUT_MS`, `worktree.ts` binary diff output and idempotent discard, wires Pi 1.8.0 built-in codemode/MCP/tool-search extensions in-process, relocates single-consumer `child-session`/`context-utilization` into `extensions/subagents`, and removes dead v1 multi-backend/`concurrencyGroup` layers.
- Background Terminals, Goals, Task List, Ask User, Context Usage, Performance Status & CI: makes `OutputBuffer.view().text` lazy, clears evicted chunk slots, fixes `TerminalManager.dispose()` `unref()` exit-13 teardown, collapses `\r` progress bars in `sanitizeTerminalText`, scopes temp dirs safely by UID/`mkdtempSync`, preserves Goal usage tokens across snapshots and deduplicates writes, keeps `TaskDashboard` cursor/filter across mutations, fixes `AskUserView` 24-row overflow + OSC 7501 `blocked` + RPC fallback, fixes `context-usage` `quietStartup` starvation and `tool_search`-activated tool counts, fixes `performance-status` aborted `TPS 0 tok/s`, and SHA-pins CI/publish workflows without duplicate validation.

## [0.12.4] - 2026-12-13

- Web Fetch: parse IPv6 addresses into canonical 128-bit words before SSRF checks, closing bypasses across non-canonical NAT64, zero-compressed 6to4, IPv4-compatible `::/96`, and Teredo encodings.
- Background Terminals: replace O(N²) chunk eviction and linear cursor scans in `OutputBuffer` with an amortized O(1) head pointer and O(log N) binary search.
- Smart Compaction: account for replacement-note bytes in `omitOldestImages`, shrink `selectStructuredTail` to fit tool definitions instead of dropping the structured window, and reject non-finite numeric byte ceilings.
- Media Understanding: crop EXIF-rotated regions in one Sharp pass instead of PNG-encoding and re-decoding the full image first.

## [0.12.3] - 2026-12-13

- Fusion recovers from missing sidekick archives, checks for active writers before switching to direct work, and preserves the retry after a failed baseline.
- Resuming a saved subagent skips unchanged profile instructions already in context.

## [0.12.2] - 2026-12-12

- Press `c` in the terminal or subagent list, or run `/term clear` or `/subagents clear`, to hide finished entries without stopping jobs or deleting history.

## [0.12.1] - 2026-12-12

- Background terminals: prevent unattended Git and GitHub CLI commands from waiting for pager input. Manual `/term start` sessions keep the user's pager.

## [0.12.0] - 2026-12-12

- Subagents: use `/fusion` for session-only delegation, model and effort selection, and branch usage. A project file alone no longer enables Fusion. For a persistent default, use `/subagents fusion on`.
- Fusion reuses a sidekick for related work, waits for dependent results without blocking questions, and pauses repeated failures for review. Result cards distinguish reported failures and blockers from normal completion.

## [0.11.6] - 2026-12-09

- Subagents: removed the `effect` 4.0.0 runtime dependency in favor of a plain TypeScript manager and buffered event channel, deleting `src/runtime.ts`; added `set_session_name`, `responseModel` lookup, and 3-minute per-tool timeouts to the process runtime for parity with in-process children, plus dual-runtime parity tests.
- Context Usage: excluded tools hidden by Pi 1.8's `codemode.mode: "only"` (and non-direct exposures) from declared tool schema token counts, and collapsed the six `lib/` helper files into one `helpers.ts` without dead exports.
- Tests: added real `AgentSession` + Pi faux-provider contract tests covering `goal` aborts and `settlementDelivery` pre-settlement continuations.

## [0.11.5] - 2026-12-09

- Settlement holds release on session switches/forks, abort signals, and a bounded deadline instead of wedging Pi when a held background terminal stays open.
- Goals pause reliably when aborted with Escape (`stopReason: "aborted"`), count cached tokens and Pi 1.8.0 `usage` entries toward token budgets, continue cleanly after zero-usage tool turns, and let `r` resume suppressed goals from `/goal`.
- Background Terminals and Subagents throttle dock/dashboard updates, skip identical dock redraws, and read O(tail) output slices instead of scanning the full 2 MiB buffer on every PTY chunk.
- Process-runtime subagents guard `child.stdin` against `EPIPE` crashes, propagate `PI_CODING_AGENT_DIR`, scan JSONL linearly, and wrap bridge replies in JSON so answers starting with `"error:"` are preserved. Resuming an archived subagent preserves its model, and worktree merges/cherry-picks keep the user's configured Git identity.
- Web Fetch truncates oversized responses to Pi's limits with a private temp artifact file (sharing `bounded-output.ts` with Firecrawl Web) and blocks SIIT, local NAT64, discard, and private 6to4 IPv6 ranges.
- Smart Compaction preserves case in `/smart-compaction max-bytes` patterns, matches per-model rules case-insensitively, bounds summarizer transcript/structured budgets by `maxRequestBytes`, and keeps the selected model visible while scrolling `/compaction-model`.
- Media Understanding records helper-model usage through `pi.appendUsage()`, bounds image file reads by `maxFileMB`, and removes a dead input listener; WebP Images leaves `view_image` region crops lossless.
- Context Usage extends the Claude 4.7+ heuristic to Claude 5.x models; Performance Status resets state on `session_start`; Subagent transcript rendering reuses `sanitizeTerminalText`.

## [0.11.4] - 2026-12-08

- Smart Compaction adds `maxRequestBytesByModel` to scope the request byte ceiling per provider or model pattern.

## [0.11.3] - 2026-12-03

- Subagent runs record their token usage in the parent session through Pi 1.8.0's `pi.appendUsage()`, so the footer cost and session stats count children. Each run reports only its own usage, summed per model.

## [0.11.2] - 2026-12-03

- Pi 1.8.0 support: resumed in-process subagents keep their session directory after the `SessionManager.open` change, the tool schemas use a TypeBox string enum again after pi-ai moved its own to pi-schema, and the tests match the new `ExecResult`.

## [0.11.1] - 2026-11-10

- In-process subagents no longer clear or replace the parent's Context Usage card, running-terminal list, or running-subagent list.
- Goals: a goal no longer spends a turn waiting while its subagents run, a request Pi is about to retry no longer counts as a blocked or idle turn, and `/goal resume` always sends the goal back to the model. Subagents no longer get goal tools.
- Background Terminals: `write_terminal` waits for output after its input even when older output is unread, and a terminal whose exit it already showed is not reported again. Cancelling `start_terminal` stops the terminal quietly and releases its hold.
- Subagents: a process child that exits or closes while asking a question no longer leaves `wait_agent` stuck on it. After `send_message` or `resume_from`, the agent shows as running right away. New agent ids are shorter.
- Smart Compaction escapes every tag that wraps quoted text, and tells apart custom messages sent in the same millisecond.
- Web Fetch blocks NAT64 addresses written in hex that point at local or private networks, and sends `Secure` cookies only over HTTPS.
- Media Understanding forgets the latest request when you switch sessions or branches, and crops images without converting the whole image first.

## [0.11.0] - 2026-11-01

- The package is now `pi-power-pack`, formerly `shariq-pi-extensions`. To switch, run `pi remove npm:shariq-pi-extensions` and `pi install npm:pi-power-pack`; extension settings files keep working.
- Firecrawl web tools register only when a Firecrawl API key is available, and a one-time notice explains how to add one.
