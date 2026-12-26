# Architecture

## Package boundary

The repository is one Pi package. Every extension is declared explicitly in `package.json#pi.extensions` (sorted), so Pi loads only intended entrypoints and `pi config` can toggle each one. Bundled operating skills (`skills/background-terminals`, `skills/fusion`, `skills/subagents`) ship in `package.json#pi.skills` alongside their extensions.

## Cross-extension contracts

Code belongs in `extensions/shared/` only when multiple extensions share the contract; single-extension internals (such as `extensions/subagents/src/child-session.ts` and `context-utilization.ts`) stay inside their owning extension.

Pi loads each extension entrypoint as its own module instance, so cross-extension state lives on process-wide `globalThis` registries keyed by UI or session — keeping in-process subagents isolated from their parent:

- **Active work dock** (`extensions/shared/activity-dock.ts`): merges live rows from Task List, Background Terminals, and Subagents into one bounded widget; headless child sessions never touch it.
- **Settlement delivery** (`extensions/shared/settlement-delivery.ts`): one private queue per session for background terminal and subagent results. Results settle at `agent_before_settle` to continue the active run, flush at the idle edge when idle, or record without launching a turn when a run was aborted. `hold(key, done)` keeps a run open for finite jobs or dependent Fusion handoffs until `done` resolves, user input arrives, or a session switch/ceiling releases it.
- **Session-published lines** (`extensions/shared/session-published.ts`): per-session publishers for running terminals, running subagents, and pending `input-mode` interrupt redirects (so `goal` does not pause an active goal on an interrupt redirect).
- **Image I/O** (`extensions/shared/image-io.ts`): lazy `sharp` loading, Pi-compatible bounded file reads, and EXIF-aware progressive fitting shared by Media Understanding and WebP Images.
- **Hook ordering**: Smart Compaction enforces `maxRequestBytes` in `context_with_system` strictly after `webp-images` (WebP fallback expansion) and `task-list` finish their `context` hooks.

## Model-facing text and tool exposure

Tool descriptions, parameter descriptions, `promptSnippet`, and `promptGuidelines` are sent with every request, and guidelines become system-prompt rules. Each rule gets one home: the tool description defines its contract, at most one guideline states when to use it, and longer operating guidance belongs in a skill. Extensions never inject runtime reminders that nudge the model toward a tool.

Pi lets each tool declare `exposure` and `annotations`:

- Tools that ask the user, manage lifecycles, or mutate session state (`ask_user`, Goals, Task List, `bg_start_terminal`/`bg_write_terminal`/`bg_stop_terminal`, all Subagents tools, and Media Understanding tools) use `exposure: "model-only"` so they stay declared under `codemode.mode: "only"` and scripts cannot call them.
- Read-only web tools (`web_fetch`, `web_search`, `web_scrape`, `dev_search`) and read-only terminal inspection (`bg_read_terminal`, `bg_list_terminals`) keep default `direct` exposure so codemode scripts can batch and filter them, and declare `readOnlyHint` annotations for permission extensions.
- Tool names stay disjoint from Paseo's native catalog (`bg_*`, `*subagent*`), enforced by `extensions/shared/pi-contract.test.ts`.

## Dependency model

Pi packages (`@earendil-works/pi-*`) and `typebox` are optional `peerDependencies` provided by Pi at runtime, plus pinned `devDependencies` for reproducible typechecking and tests. Third-party runtime modules live in root `dependencies`:

- `@lydell/node-pty` — PTY backend under Node (Bun uses its built-in terminal API);
- `node-html-markdown`, `node-html-parser` — HTML-to-Markdown conversion for Web Fetch;
- `sharp` — image conversion, cropping, and resizing for Media Understanding and WebP Images.

`bun.lock` drives CI installs; `package-lock.json` is kept in sync for Pi's npm-based Git installs.

## Runtime state and portability

Installed package directories are read-only — Pi may replace them on update. Writable state goes through Pi's APIs (`getAgentDir()`, `CONFIG_DIR_NAME`) and `os.tmpdir()`:

- User settings under `<agent-dir>/`: `smart-compaction.json`, `input-mode.json`, `media-understanding.json`, `webp-images.json`, `subagents.json`.
- Media Understanding saved copies: `<agent-dir>/media-understanding/` (pruned after 30 days).
- Subagent catalog and isolated worktrees: `<agent-dir>/subagents/catalog.json` (lock-protected across processes) and `<agent-dir>/subagent-worktrees/`.
- Goal and Task List state: branch-local Pi custom session entries.
- Trusted project overrides: `<project>/<CONFIG_DIR_NAME>/` (e.g. `.pi/subagents.json`, `.pi/pi-context-usage.json`).
- Terminal spill logs and oversized web artifacts: mode-`0700` private temporary directories under `os.tmpdir()`.

Paths use `node:path`, `getAgentDir()`, `CONFIG_DIR_NAME`, and `os.homedir()`, with platform branches only where third-party credential paths differ (Firecrawl CLI). Credentials stay in Pi auth storage, environment variables, `<agent-dir>/.env`, or service credential stores.
