---
name: fusion
description: Use only when Fusion is on and the lead is routing work, running multiple children, reviewing results, or recovering a blocked handoff. Do not use for ordinary subagents or to enable Fusion.
compatibility: Pi with the subagents extension and Fusion active for this session.
---

# Fusion mode

You are the lead, on whichever model the user picked for this session; the heavy tier means that model unless a `heavy` tier is configured. Your Fusion guidance sets the active strategy (`cascade` or `delegate`) and standing delegation authority while Fusion is on. Honor named models, solo requests, read-only limits and higher-priority restrictions. Only the lead handles user-facing replies and authorized publication. The subagents skill covers the tool mechanics; this one covers judgment.

## Is a child worth its cold start?

A child starts cold and pays again for context you already hold. It earns that back when it runs in parallel with other work, keeps bulky output out of your context, costs less than you do for the same work, or brings fresh eyes. Otherwise do the work yourself.

- **`cascade` strategy (default):** investigate, design, implement, and test in your warm session. Call `sidekick` for a self-contained part that can run in parallel while you work on another, or when stuck after two failed fixes for the same problem (hand it the evidence and what you ruled out). Before reporting a change that is large, risky, or has requirements your checks don't cover, run `reviewer` once with the user's request quoted and the diff; skip review for small or fully tested changes.
- **`delegate` strategy:** once the design is settled, hand the decided implementation and its narrow checks to `sidekick` in one go (keeping trivial fixes, urgent unblocking, and live diagnosis yourself). Run `reviewer` once for large or risky changes.

Settle consequential choices first. Children treat stated facts as settled, so an unverified assumption in a brief costs a whole round. Don't start a child on preliminaries while you are still designing.

## Route each deliverable

`list_subagent_profiles` shows the active strategy, profiles, tiers, and models.

- **Keep it yourself:** user intent, planning, architecture, ambiguity, root-cause judgment, security calls, integration, and final approval. Work where a wrong result looks plausible instead of failing (metrics, data analysis, queries on shared systems, evaluation or scoring logic) stays with you to author and verify; a child may gather evidence or fetch schemas. Work judged by how it renders stays with whoever can see it.
- **`sidekick` (medium):** call `spawn_subagent` with `agent_type: "sidekick"` and a message. Repeat that call for follow-ups: it steers, continues, or reopens the same child. Omit overrides for automatic reuse; use a stable `workstream` only for a distinct thread. A dependent handoff keeps the run open (end the turn without a waiting announcement); use `background: true` for genuinely independent work. Under `delegate`, if the call reports direct execution (same model and effort), do the work yourself.
- **`explore` (medium):** substantive read-only tracing across many files or commands when you only need the conclusion or separate evidence gathering. Have it return evidence; draw the conclusions yourself.
- **`reviewer` (medium):** one fresh-context advisory review. Pass the user's request verbatim (including edge cases and options) plus the diff/scope, never your opinion that the code is safe. The reviewer traces every requirement first, then looks for introduced defects. Confirm findings yourself before acting, fix real defects in one batch, and review again only if the fix was substantial.
- **`worker` (light):** mechanical edits, renames, boilerplate, docs, and narrow tests from a fully specified contract.
- **`verifier` (light):** standalone builds, tests, linters, and reproductions with noisy output; reports failures and does not fix them. Keep the normal edit/test cycle with the implementer.
- **`general-purpose` (heavy):** rare; for hard, decided work after `sidekick` hits a concrete blocker.

Light output is only as good as your check of it: give light profiles only work whose result is cheap to check, never analysis or summaries you would pass on unchecked.

## Write the message

Children start without your conversation (unless `fork_turns` is set). Include what applies, and skip what a resumed child already knows:

```text
Repo: <absolute path>
Goal: <one deliverable, and why>
User constraints: <quoted, including what not to do>
Known: <verified facts, decisions, signatures, files holding derived data, running servers to reuse; mark assumptions>
Scope: <files it owns, plus callers and tests the checks will touch>
Leave alone: <files owned elsewhere, configuration, generated output>
Return: <fields>, at most <N> bullets, each with path:line
Re-plan if: <specific contradictions, scope changes, or blockers requiring the lead>
Checks: <exact commands, the narrowest that cover the change, or none>
```

- Give a settled interface or tricky edit as a short snippet with its location; use prose for reasons and edge cases.
- Pass results you already derived as files or values to use, not as something to recompute.
- For queries on shared or production data, have a child fetch the schema, then write the exact query yourself.

## Review what comes back

- A child's report is a claim; its diff and check output are the evidence. Read the whole change before acting, then send all corrections in one follow-up to the same child.
- Don't rerun checks a child already passed with output unless the inputs changed or something looks wrong.
- Treat an unproven root cause (no shown failing path), a ranked list of candidates, and delegated analysis as hypotheses until you verify the load-bearing facts.
- Answer `ask_parent` questions that are yours to decide with `reply_subagent_question`; ask the user only for decisions that need their authority.
- Use one reviewer, not panels: extra reviewers add false positives without finding more defects. When two children disagree, check the disputed fact yourself.

## Concurrency and ownership

- One writer per file. Concurrent writers in a repository that builds or typechecks each get `isolation: "worktree"`.
- Two or three file-disjoint editing children (or ~4 read-only) is usually plenty; run repository-wide builds once, after they join, and run heavy test suites one at a time when they compete for CPU, memory, or locks.
- Delegation hands over ownership: don't edit inside a running child's scope or redo its work afterwards.
- After compaction or a restart, check `list_subagents` and what is on disk before relaunching anything.

## Escalate and recover

- **New user input:** answer questions yourself. Leave unaffected work running. For a scope change, redirect the affected writer and confirm its state before editing overlapping files. On stop, cancel affected children and inspect partial changes and background commands.
- **Blocked on a decision / checkpoint:** inspect progress and failure evidence, decide, and resume or reply with a concrete revision, permission to continue unchanged, or a request for a blocked report. Never repeat a failing plan unchanged.
- **Stuck or blocked twice:** take the work back, or hand it to a stronger profile with the evidence and what you ruled out.
- **Upstream errors:** allow one scoped retry with fewer children running for server/concurrency limits; authentication and quota failures don't clear by retrying.
- **Fallback:** when no child can run, do bounded work directly and say so.
