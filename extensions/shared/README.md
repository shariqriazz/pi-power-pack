# Shared extension helpers

Runtime helpers used by more than one extension. This directory is not an extension and has no entry in the package manifest.

## Modules

- `activity-dock.ts`: one bounded **Active work** widget that merges live rows from Task List, Background Terminals, and Subagents, ordered by urgency. Headless child sessions never touch it.
- `bounded-output.ts`: head-truncates oversized tool output to Pi's byte and line limits and writes the full payload to a UID-scoped private temporary file (shared by Web Fetch and Firecrawl Web).
- `image-io.ts`: lazy `sharp` loading, EXIF-aware sizing, Pi-compatible bounded file reads, and progressive quality/dimension fitting (shared by Media Understanding and WebP Images).
- `model-picker.ts`: searchable TUI model selector overlay (shared by Smart Compaction and Subagents Fusion).
- `string-enum.ts`: string enum schemas typed for TypeBox's `Static`; pi-ai 1.8.0 builds its own on pi-schema, which `Type.Object` cannot infer.
- `session-published.ts`: per-session lists that one extension publishes and another reads, such as running terminals, running subagents, and pending `input-mode` interrupt redirects. Entries are keyed by session, so an in-process subagent loading the same extensions cannot replace or remove its parent's list.
- `settlement-delivery.ts`: one queue per Pi session for asynchronous results. While the parent runs (or during preflight before `agent_start`), results wait privately; at `agent_before_settle` they are appended as custom messages and continue the same run, so hosts never see Pi settle with a result waiting. Results arriving while idle are delivered at the idle edge and the last one starts a single model turn; results queued during an aborted run are recorded without launching a turn inside `session.abort()`. `hold(key, done)` keeps the run from settling until `done` resolves; a new user message, abort, or session switch clears holds. A sender can key a result and withdraw it before delivery when the model already saw it through a tool.
- `tool-card.ts`: compact tool call and result cards with expandable output.
- `tui-dashboard.ts`: width-safe, sanitized drawing helpers, key-hint formatting (`configuredKeys`), and finished-row dismissal for terminal dashboards.

Pi loads each extension entrypoint as its own module instance, so state that several extensions share (the dock, the settlement queue, and the per-session lists) lives on a process-wide `globalThis` registry rather than in module variables. In-process subagents run their own sessions in the same process, so anything one session publishes for another extension is keyed by its session.

Keep behavior that only one extension uses inside that extension. Move code here only when several extensions share the same contract, and delete a module here once nothing imports it.
