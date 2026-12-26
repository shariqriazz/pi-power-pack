# AGENTS.md

`pi-power-pack` packages Pi extensions as one root npm/Git package (`extensions/<name>/index.ts`), individually toggleable via `pi config`.

## Commands

- `mise install --locked` — install pinned Bun and Node toolchains.
- `mise exec --locked -- bun install` — install locked dependencies.
- `mise exec --locked -- bun fmt` — format repository (`bunfig.toml`, width 120).
- `mise exec --locked -- bun run validate` — typecheck, format check, Node test suite (`scripts/run-tests.mjs`), and package checks (`scripts/validate-package.mjs`).
- `mise exec --locked -- bun run pack:inspect` — dry-run npm tarball file list.

## Non-obvious invariants

- **Single root package:** Declare every extension entrypoint in `package.json#pi.extensions` (alphabetically sorted); never create nested packages under `extensions/`. Every `extensions/<name>` needs a `README.md` and `*.test.ts`.
- **Bundled skills:** Keep `skills/{background-terminals,fusion,subagents}` aligned with their extensions; Pi loads them from the package — never copy them into `<agent-dir>/skills`.
- **Dependencies & dual lockfiles:** Put third-party runtime modules in root `dependencies`; keep `@earendil-works/pi-*` and `typebox` as optional `peerDependencies` + pinned `devDependencies`. Refresh both `bun.lock` (CI) and `package-lock.json` (Pi's npm-based Git installs) via `npm install --package-lock-only --ignore-scripts` whenever dependencies or `version` change.
- **Shared helpers & module isolation:** Move code to `extensions/shared/` only when multiple extensions share the contract, and delete unused modules. Because Pi loads each extension entrypoint as its own module instance, cross-extension state (`activity-dock.ts`, `settlement-delivery.ts`, `session-published.ts`) lives on process-wide `globalThis` registries keyed by session or UI so in-process subagents cannot clobber parent state.
- **Paseo tool-name boundary:** Keep tool names disjoint from Paseo's native catalog (`bg_*` for Background Terminals, `*subagent*` for Subagents); guarded by `extensions/shared/pi-contract.test.ts`.
- **Goals vs. Task List & subagent capabilities:** Keep `extensions/goal` and `extensions/task-list` independent (both use branch-local session entries). Classify new session-only planning tools in `READ_CAPABILITY_TOOLS` (`extensions/subagents/src/backends/pi.ts`) so restrictive child profiles can use them without gaining write/execute authority.
- **Writable state & portability:** Use `getAgentDir()` or `CONFIG_DIR_NAME`, never install/home/checkout paths. Extension config files: `smart-compaction.json`, `input-mode.json`, `media-understanding.json`, `webp-images.json`, `subagents.json`.
- **Model-facing text & tool exposure:** Tool descriptions, parameter descriptions, `promptSnippet`, and `promptGuidelines` ship on every turn — keep them short, one home per rule, no nudging reminders, and set `exposure` + `annotations` (see `docs/ARCHITECTURE.md`). Update companion guidance tests with wording changes.
- **Releases & licenses:** Bump `package.json#version` (and `package-lock.json`) ONLY on functional changes; pushing a new version to `main` auto-publishes to npm with OIDC provenance (`.github/workflows/publish-npm.yml`). Preserve third-party license files beside covered code (`extensions/context-usage/LICENSE`).

## Module pointers

- `extensions/shared/` — cross-extension contracts (dock, settlement queue, session-published lines, bounded output, image I/O, model picker, TUI primitives, real-Pi contract tests).
- `extensions/subagents/src/` — manager, in-process (`backends/pi.ts`) and RPC process (`backends/pi-process.ts`) runtimes, `child-bridge.ts`, `fusion.ts`, `handoff.ts`, `worktree.ts`.
- `extensions/smart-compaction/` — `engine.ts`, `cached.ts`, `structured.ts`, `prompt.ts`, `config.ts` (`context_with_system` enforces byte ceilings after `webp-images` and `task-list` `context` hooks).
- `scripts/` — `run-tests.mjs` and `validate-package.mjs`.

## Docs

- `docs/ARCHITECTURE.md` — cross-extension contracts, tool exposure, runtime state, portability.
- `docs/DEVELOPMENT.md` — validation, adding extensions, upgrading Pi, npm releases.
- `docs/CHANGELOG.md` — release notes read by Pi via `package.json#pi.changelogPath`.

Automatically keep `README.md`, `AGENTS.md`, `docs/`, and affected `extensions/<name>/README.md` accurate in the same change whenever code, commands, invariants, operations, or settled decisions change, and prune obsolete lines. Extension READMEs describe current behavior only.
