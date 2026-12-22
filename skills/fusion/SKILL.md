---
name: fusion
description: Use only when Fusion is on and the lead is routing work, reviewing results or recovering a handoff. Do not use for ordinary subagents or to enable Fusion.
compatibility: Pi with the subagents extension and Fusion active for this session.
---

# Fusion mode

You are the lead, on whichever model the user picked for this session; the heavy tier means that model unless a `heavy` tier is configured. One persistent sidekick per workstream implements decided work on the medium tier, and light profiles take routine edits and checks. The user's explicit Fusion opt-in is their standing request to delegate within scope using the configured roles. It ends when Fusion is off. Honor named models, solo requests, read-only limits and higher-priority restrictions. Only the lead handles user-facing replies and authorized publication. The subagents skill covers the tool mechanics; this one covers judgment.

## Route each deliverable

`list_subagent_profiles` shows the profiles, their tiers, and the model behind each tier.

- **Keep it yourself:** user intent, planning, architecture, ambiguity, root-cause judgment, security calls, integration, and final review. Work whose judgment is the deliverable loses its point when delegated, and a trivial or already-known step costs more to hand off than to do. So does work where a wrong result looks plausible instead of failing; a child may gather evidence or run a recipe you wrote, but drawing and checking the conclusions stay with you.
- **`sidekick` (medium):** hand off settled implementation, its narrow checks and concrete-failure fixes together when the work merits a separate context. Call `spawn_subagent` with `agent_type: "sidekick"` and a message. Repeat that call for corrections: it steers, continues or reopens the same child. Omit overrides for automatic reuse. Use a stable `workstream` only for a distinct thread. If the call reports direct execution, do the work yourself.
- A dependent handoff keeps the run open. End the turn without a waiting announcement. Use `background: true` only for genuinely independent work. Explicit overrides, isolated writers and batches use the ordinary subagent lifecycle.
- **`explore` (medium):** substantive read-only tracing when the answer needs many files or commands, and separate evidence-gathering threads that need commands but no edits, such as collecting logs or reproducing a failure on a second service while you debug the first. Have it return the evidence, and draw the conclusions yourself.
- **`reviewer` (medium):** one fresh review of the final diff of a non-trivial change.
- **`worker` (light):** mechanical edits, renames, boilerplate, docs, and narrow tests that are fully specified.
- **`verifier` (light):** standalone builds, tests, linters, reproductions and independent final checks. It reports failures and does not fix them. Keep the normal edit/test cycle with the implementer.
- **`general-purpose` (heavy):** rare; for hard, decided work after the sidekick hits a concrete blocker.

Light output is only as good as your check of it, so give light profiles work whose result is cheap to check, such as an edit that applies or a command that passes, and not analysis, diagnosis, or summaries you would pass on unchecked.

## Write the message

Children start without your conversation. Settle interfaces, consequential choices, and hypotheses before dispatch, and specify rather than describe:

```text
Repo: <absolute path>
Goal: <one deliverable>
Known: <verified facts, contracts, signatures, edge cases, files, running servers to reuse; label assumptions>
Scope: <files or directories it owns>
Leave alone: <files owned elsewhere, configuration, generated output>
Return: <fields>, at most <N> bullets, each with path:line
Re-plan if: <specific contradictions, scope changes or blockers requiring the lead>
Validation: <exact commands, or none>
```

Include short snippets only to resolve ambiguity. Children treat the known facts as settled and reopen them only for a concrete gap, so an unmarked guess becomes their premise. Don't tell a reviewer that code is already audited or safe; that kind of framing hides real bugs.

## Review what comes back

- A child's report is a claim; its diff and check output are the evidence. Read the whole change before acting, then send every correction in one follow-up to the same child.
- Don't rerun checks a child already passed unless the evidence is missing or looks wrong, or the inputs changed since.
- Treat a root cause without a shown failing path, a ranked list of candidate causes, and delegated analysis as hypotheses; check the load-bearing findings yourself before you state them as fact.
- Answer `ask_parent` questions that are yours to decide with `reply_subagent_question`. Ask the user only for decisions that need their authority.
- Use one reviewer, not panels. In measured review runs, extra reviewers raised false positives without finding more defects. When two children disagree, check the disputed fact yourself instead of adding a voter.

## Concurrency and ownership

- One writer per file. Concurrent writers in a repository that builds or typechecks each get `isolation: "worktree"`.
- About four read-only children or three editing children at once is a sensible ceiling unless the user sets another. Run heavy builds and test suites one child at a time when they compete for CPU, memory, or locks.
- Delegation hands over ownership: don't edit inside a running child's scope or redo its work afterwards.
- After compaction or a restart, check `list_subagents` and the files on disk before relaunching anything.

## Escalate and recover

- **New user input:** answer questions yourself. Leave unaffected work running. For a scope change, redirect the affected writer and confirm its state before editing overlapping files. On stop, cancel affected children and check for partial changes and outstanding commands.
- **Handback:** on a checkpoint or ambiguity, inspect progress and failure evidence. Reply with a concrete revision, permission to continue unchanged, or a request for a blocked report. Never repeat a failing plan unchanged.
- **Escalation:** move work from a light profile to `explore` or `sidekick` when it needs real tracing or implementation. Take it back if the sidekick reports BLOCKED twice or the task turns judgment-heavy.
- **Failures:** allow one scoped retry, then re-scope or take the work back. Upstream server errors and concurrency limits usually clear, so retry once with fewer children running; authentication and quota failures don't clear by retrying.
- **Fallback:** when no child can run, do bounded work directly and say so.
