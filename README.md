# Pi Power Pack

[![npm](https://img.shields.io/npm/v/pi-power-pack)](https://www.npmjs.com/package/pi-power-pack)
[![Downloads as shariq-pi-extensions](https://img.shields.io/npm/dt/shariq-pi-extensions?label=downloads%20as%20shariq-pi-extensions)](https://www.npmjs.com/package/shariq-pi-extensions)
[![GitHub stars](https://img.shields.io/github/stars/shariqriazz/pi-power-pack)](https://github.com/shariqriazz/pi-power-pack)
[![CI](https://github.com/shariqriazz/pi-power-pack/actions/workflows/ci.yml/badge.svg)](https://github.com/shariqriazz/pi-power-pack/actions/workflows/ci.yml)

Subagents, background terminals, smart compaction, goals, a task list, structured questions, image/video/audio understanding, WebP images, and web search for the [Pi](https://github.com/earendil-works/pi) coding agent — packaged as one suite where every extension can be toggled individually with `pi config`.

Formerly [`shariq-pi-extensions`](https://www.npmjs.com/package/shariq-pi-extensions) (same code and author; see [Moving from shariq-pi-extensions](#moving-from-shariq-pi-extensions)).

## Quick start

```bash
pi install npm:pi-power-pack
# or latest source from GitHub:
pi install git:https://github.com/shariqriazz/pi-power-pack
```

Run `/reload` in an open Pi session after installing; new sessions load the package automatically.

## What's included

Toggle any extension on or off with `pi config`, save, and run `/reload`. Extensions marked "Off" also need their settings file under `<agent-dir>`; see each extension's README for commands, tools, and config.

| Extension                                                         | What it does                                                                                                                       | Default                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| [Subagents](extensions/subagents/README.md)                       | Background Pi agents with profiles, worktree isolation, peer messaging, takeover dashboard, and `/fusion` session mode.            | On; Fusion mode off                |
| [Background terminals](extensions/background-terminals/README.md) | Managed PTYs for servers, builds, watchers, and long scripts; results arrive automatically.                                        | On                                 |
| [Smart Compaction](extensions/smart-compaction/README.md)         | Six-section checkpoints with computed file, worktree, terminal, and subagent state, prompt-cache reuse, and token/byte thresholds. | On (`/smart-compaction` to change) |
| [Goals](extensions/goal/README.md)                                | Long-running objectives with an evidence checklist, continuation gates, and an optional token budget.                              | On                                 |
| [Task list](extensions/task-list/README.md)                       | Branch-safe live checklist for multi-deliverable work (`/tasks`).                                                                  | On                                 |
| [Structured questions](extensions/ask-user/README.md)             | `ask_user` lets the agent present one multiple-choice decision instead of guessing.                                                | On                                 |
| [Media understanding](extensions/media-understanding/README.md)   | `view_image` zoom, `ask_image`, `ask_video`, `ask_audio`, and optional on-arrival image descriptions.                              | Off (`media-understanding.json`)   |
| [WebP images](extensions/webp-images/README.md)                   | Re-encodes incoming images as WebP and sends JPEG/PNG fallback to models without WebP support.                                     | Off (`webp-images.json`)           |
| [Firecrawl web](extensions/firecrawl-web/README.md)               | `web_search`, `web_scrape`, and `dev_search` through Firecrawl.                                                                    | On when a Firecrawl API key is set |
| [Web fetch](extensions/web-fetch/README.md)                       | `web_fetch` reads one known URL as Markdown/text/HTML with SSRF guards and no search credits.                                      | On                                 |
| [Context usage](extensions/context-usage/README.md)               | Startup card breaking down system prompt, `AGENTS.md`, skills, tools, and session context.                                         | On                                 |
| [Performance status](extensions/performance-status/README.md)     | Tokens per second, time to first token, elapsed time, and active tool for each response.                                           | On                                 |
| [Input mode](extensions/input-mode/README.md)                     | `/input-mode` sets whether Enter steers, interrupts, or queues a follow-up while the agent works.                                  | On (Pi's normal `steer`)           |
| [Shell shortcuts](extensions/shell-shortcuts/README.md)           | `/exit` as an alias for `/quit`.                                                                                                   | On                                 |

The package also ships the `ember-warm-dark` theme and the `background-terminals`, `fusion`, and `subagents` skills (loaded directly from the installed package). Tool names are scoped (`bg_*`, `*subagent*`) so they never collide with Paseo's host tools.

## Update & remove

```bash
pi update --extensions --no-approve
pi remove npm:pi-power-pack
# or: pi remove git:https://github.com/shariqriazz/pi-power-pack
```

After an update, Pi displays changes from [docs/CHANGELOG.md](docs/CHANGELOG.md).

## Moving from shariq-pi-extensions

`shariq-pi-extensions` is deprecated. Switch without installing both packages at once:

```bash
pi remove npm:shariq-pi-extensions
pi install npm:pi-power-pack
```

Existing extension settings files (`smart-compaction.json`, `subagents.json`, etc.) keep working; re-apply any per-extension toggles in `pi config`.

## Development

```bash
mise install --locked
mise exec --locked -- bun install
mise exec --locked -- bun run validate
mise exec --locked -- bun run pack:inspect
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the release and upgrade workflow, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for cross-extension contracts.

## Credits and license

Follow updates on X: [@shariqriazzz](https://x.com/shariqriazzz). Parts of this suite began with work by [Ben Davis](https://github.com/davis7dotsh) and [Thomas Mustier](https://github.com/tmustier); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Released under the [MIT License](LICENSE).
