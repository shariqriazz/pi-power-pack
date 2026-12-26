# Pi subagents

Pi-only child agents with persistent child sessions, configurable profiles, context forks, resumable runs, optional worktree isolation, and a live dashboard.

## Topology

Only the main Pi session starts subagents. Children can list and message existing peers through the main session's manager, but they never receive spawn, management, or batch tools, so agents cannot start agents.

## Parent tools

- `spawn_subagent`: start one background child, optionally with a profile, persona, capability, context fork, model override, or isolated worktree. `resume_from` continues a finished child.
- `task`: start a batch of up to `maxConcurrent` children. Capacity is reserved for the whole batch, or none of it starts.
- `send_subagent_message`: steer a running child or start the next turn of an idle one.
- `wait_subagent`: collect results that are already available; running children are listed as pending. It never blocks.
- `check_subagent`: show one child's status and latest output.
- `list_subagents`: list live and archived resumable children.
- `list_subagent_profiles`: list profiles, personas, defaults, and the concurrency limit.
- `close_subagent`: stop running children and keep their transcripts.
- `reply_subagent_question`: answer a child's blocking `ask_parent` question.
- `apply_subagent_changes`: inspect, patch, cherry-pick, merge, or discard an isolated child's worktree.

All parent tools use `model-only` exposure, so codemode scripts cannot call them.

The lead delegates only on request. Enabling Fusion is a standing request for in-scope delegation while the mode is active.

Children receive `message_parent`, `ask_parent`, `list_peers`, and `message_peer`. `list_peers` lists the other agents, not the caller, and a child cannot message itself. Peer messages go through the main session's manager and can steer a running child or continue an idle one.

## Result delivery

A child's result is delivered to the parent as a custom message. If the parent is idle, the message starts a new parent turn. If the parent is busy, results wait in a private queue and are delivered together just before the parent's run would settle, continuing that run. They never appear as user-authored or follow-up input. A result that `wait_subagent` already returned is withdrawn from the queue, so it does not arrive a second time. Background Terminals uses the same queue.

## Profiles and capabilities

Built-in profiles:

- `general-purpose`: full access;
- `explore`: investigation with reads and command execution, no file edits;
- `plan`: investigation that ends in an implementation plan, no file edits.

Capability modes:

- `read-only`: allowlisted read and search tools plus parent communication;
- `read-write`: the read-only set plus `write` and `edit`, without shell execution;
- `execute`: the read-only set plus `bash` and background terminals, without direct edits;
- `all`: every tool the child loads.

Restrictive modes fail closed: an extension tool is unavailable until it is classified in `src/backends/pi.ts`, and a child-only `tool_call` check refuses unclassified tools at call time, including tools registered later. The session-only `task_list` tool is allowed in every mode.

## Runtimes and review options

Children run in-process by default: fast to start and light on memory. In-process children load the same packages, extensions, and Pi's built-in extensions (`codemode`, MCP, and tool search) when `extensions` is enabled (with `codemode` model-catalog helpers disabled in `read-only` mode). Each tool call inside an in-process child times out after three minutes.

Each run's token usage is recorded in the parent's session through `pi.appendUsage()` (Pi 1.8.0 or newer), so the footer's cost and the session stats count their children.

A profile with `"runtime": "process"` runs each child as its own `pi --mode rpc` process instead. The child gets the full CLI setup and process isolation so a crash or memory blowup stays in the child. The cost is a second or two of startup and a separate process per child. A child-only extension loaded with `-e` enforces the capability inside the process (excluding `codemode` in `read-only` mode) and carries `message_parent`, `ask_parent`, `list_peers`, and `message_peer` over Pi's RPC dialog protocol with a per-spawn nonce. Closing the parent closes the child's input, and the child shuts down.

`codemode` (except process-runtime `read-only`) and `tool_search` are allowed in restrictive capability modes; each tool a codemode script calls passes the same check, so a script cannot widen a child's capability.

Profiles can also shape what the child starts with. None of these settings reach the model:

- `"tools": ["read", "grep"]`: an exact allowlist on top of the capability;
- `"skills": false`: start without skills;
- `"contextFiles": false`: start without `AGENTS.md` and `CLAUDE.md` files, for an unbiased review;
- `"extensions": false`: start without discovered extensions.

User profiles and personas live in `<agent-dir>/subagents.json`. Trusted projects can override them in `.pi/subagents.json`:

```json
{
  "maxConcurrent": 6,
  "profiles": {
    "reviewer": {
      "description": "Review changes without editing",
      "instructions": "Find correctness and regression risks. Cite files and lines.",
      "capability": "execute"
    },
    "fresh-eyes": {
      "description": "Independent review that ignores repository instructions",
      "capability": "execute",
      "runtime": "process",
      "contextFiles": false
    }
  },
  "personas": {
    "concise": {
      "instructions": "Return only findings, evidence, and the recommended action."
    }
  }
}
```

Project configuration is ignored for untrusted projects. `maxConcurrent` is bounded to 1–50 and defaults to 50. `/subagents profiles` lists profiles, and `/subagents config` opens a validated editor for the global or trusted-project file.

## Fusion mode

Fusion is off by default. Open `/fusion` in Pi to see the pairing, switch strategies, or choose models. Enabling it grants standing authority to use the configured roles within your request. You can still ask it to work solo. The lead always owns intent, planning, architecture, security decisions, integration, and final approval.

Two strategies are available via `fusionStrategy` in `subagents.json` or `/fusion`:

- `cascade` (default): the lead investigates, builds, and tests in its own warm context; `sidekick` is used for a self-contained parallel part or when stuck after two failed fixes for the same problem; `reviewer` runs once before reporting large, risky, or uncovered changes. Best when child tiers cost as much as or more than the lead.
- `delegate`: once the design is settled, the lead hands implementation and its narrow checks to `sidekick` in one go (keeping trivial fixes and live diagnosis). Best when child tiers are significantly cheaper than the lead.

- `/fusion on` and `/fusion off` override the default for this session. `/fusion cascade`, `/fusion delegate`, or `/fusion strategy` switch strategy for this session. `/fusion reset` clears session overrides. Reloading or switching sessions also clears them.
- `/fusion medium` and `/fusion light` choose a tier's model and thinking effort for this session. They do not enable delegation. Choose the lead with Pi's `/model`. Check the effective pairing with `/fusion status`.
- `/fusion usage` shows lead, sidekick and other child tokens and recorded costs on this branch. It includes earlier work outside Fusion. Missing prices are marked unavailable. Child usage appears when a run settles.
- `/subagents fusion on | off | cascade | delegate` saves global defaults in the user's `subagents.json`. A trusted project's `"fusion": false` can turn that default off. A project file alone cannot authorize delegation. The session choice takes precedence.

### Handoffs

A plain `spawn_subagent` with `agent_type: "sidekick"` reuses the current session's implementer for the workspace. A follow-up steers it while running, continues it when idle, or reopens its saved session. If that file is missing, automatic handoff starts a replacement unless another process owns the running child. An explicit `resume_from` still requires the requested session. Use `workstream` to name a separate thread. Changes to model or policy start a fresh thread after existing work finishes. Under `delegate`, if the lead and sidekick have the same model and effort, the default request returns to the lead for direct execution only when the workstream has no active writer. A named thread or background request can still use an independent context.

The tool returns immediately. For dependent work, Pi keeps the run open at settlement until the child finishes or asks a question. Input, cancellation, session changes or the 30-minute wait ceiling can release the wait without implying the child finished. Use `background: true` for independent work. Batches, worktrees, explicit resumes and calls with model, policy or context overrides use normal background dispatch and explicit IDs.

Sidekicks implement and run narrow checks together. They ask the lead about changed assumptions. Sidekicks and workers also pause between turns after a repeated failing shell command, three identical read-only turns, or `fusionReviewTurns` tool-using turns (default 40, configurable from 1 to 1000). The first successful `edit` or `write` in a handoff clears baseline failures so the sidekick gets one retry after the initial fix. Further edits do not reset the retry count. The lead answers through `reply_subagent_question`. New user input gives the lead context about active writers. A request to redirect work is not a rollback of completed edits.

A normal child stop does not prove success. The dashboard and result card distinguish a reported pass, failure, blocker or change ready for review using the first `RESULT:` line. The lead still checks the evidence.

Fusion adds these profiles and tiers:

| Profile           | Tier   | Capability | Use                                                                      |
| ----------------- | ------ | ---------- | ------------------------------------------------------------------------ |
| `sidekick`        | medium | all        | decided implementation and debugging from a concrete failure             |
| `explore`         | medium | execute    | substantive read-only tracing                                            |
| `reviewer`        | medium | execute    | fresh-context review: traces requirements first, then introduced defects |
| `worker`          | light  | all        | fully specified mechanical edits, docs, narrow tests                     |
| `verifier`        | light  | execute    | builds, tests, and reproductions; reports failures only                  |
| `general-purpose` | heavy  | all        | hard decided work after the sidekick is blocked                          |

Each tier maps to a model and thinking level for children; the lead keeps the model you selected in Pi. An unset tier, or an unset field, inherits the parent session's, so with no `tiers` block every child runs on the parent's model:

```json
{
  "fusion": true,
  "fusionStrategy": "cascade",
  "tiers": {
    "light": { "model": "provider/fast-model", "thinking": "medium" },
    "medium": { "model": "provider/coding-model", "thinking": "xhigh" }
  }
}
```

Any profile can set `"tier"`, with or without Fusion mode. A profile's own `model` and `thinking` win over its tier, and a call's overrides win over both. Profiles you define with the same names are merged over the Fusion defaults, so you can change one field without restating the rest. `list_subagent_profiles` and `/subagents profiles` show the mode, the tiers, and each profile's tier. A child started from a Fusion profile can still be resumed after the mode is turned off.

Only the lead sees the Fusion guideline and the `fusion` skill; children keep the default rules and cannot start agents.

## Context and continuation

New children start without parent context. `fork_turns` can be `all` or a positive number of recent user turns; the fork keeps user messages and final assistant text and drops thinking, tool calls, and tool results.

Every child has a persistent Pi session file. `resume_from` continues a finished or cancelled child with its transcript, tool state, and id, including after a parent reload or restart. An archived child resumes with its stored profile, persona, capability, and worktree unless the call overrides them, and keeps its stored model when available unless the call selects another one. Otherwise the profile, tier and inherited model apply. Thinking effort follows the call, profile, tier and inherited effort. On archive resume, Pi sends profile instructions only if they changed or are no longer in the active context. A child still loaded in this session keeps its settings, so a resume call that passes different ones is rejected. A run interrupted by cancellation or reload is recorded as `cancelled`, not as a failure.

A child running in another Pi process cannot be resumed, and its worktree cannot be changed, until that process finishes or exits; a crashed owner is detected and its child becomes resumable.

Non-secret metadata is stored in the parent session and in `<agent-dir>/subagents/catalog.json`, so children started by another Pi process stay discoverable; catalog writes are locked across processes. Each child's transcript stays in its own Pi session file. Only live children appear in the Active work dock.

## Worktree isolation

Children share the workspace by default. `isolation: "worktree"` needs a clean source checkout. It creates a branch and a persistent git worktree from `HEAD` under `<agent-dir>/subagent-worktrees/`. A dirty source is rejected rather than giving the child stale code.

`apply_subagent_changes` supports `inspect`, checked `patch` application, commit-preserving `cherry-pick`, `merge`, and `discard`. Cherry-pick and merge are tried in a temporary worktree first, so a conflict leaves the source checkout unchanged. `discard` asks for confirmation in interactive mode. A failed spawn removes the worktree it created.

## UI

Press `c` in the list or run `/subagents clear` to hide all finished runs, including failed and cancelled ones. Running agents stay visible. Messages, saved sessions and worktrees remain intact. A resumed agent appears again.

Lifecycle tools render as compact cards with expandable detail. Running children appear in the shared **Active work** dock with elapsed time and their current tool.

- `/subagents` or `/subagents agents` opens the dashboard: a split list and inspector on wide terminals with status counts, model, profile, access, context use, current tool, queue, and latest output. Stopping a running child takes `x` twice.
- The takeover view shows the live transcript and accepts follow-up input.
- `/subagents peers` shows the peer-message log.
- `/btw <question>` starts a read-only side investigation owned by the user. It opens in the takeover view and records its answer without waking the parent model.

## Layout

- `src/manager.ts`: lifecycle, snapshots, cancellation, and retention
- `src/fusion.ts`, `src/handoff.ts` and `src/ui/fusion.ts`: role instructions, review checkpoints, handoff reuse and session controls
- `src/backends/pi.ts`: in-process Pi child sessions, capability filtering, shared event translation, context seeding, resume, and the parent bridge
- `src/backends/pi-process.ts`: process-runtime children over Pi's RPC protocol
- `src/child-bridge.ts`: the extension loaded into process-runtime children for capability enforcement and the parent bridge
- `src/config.ts`: profiles, personas, validation, and limits
- `src/catalog.ts`: global resumable-agent catalog
- `src/context.ts`: context forks and profile prompt assembly
- `src/worktree.ts`: worktree creation, inspection, preflight, integration, and cleanup
- `src/ui/`: dashboard, transcript, and takeover views
