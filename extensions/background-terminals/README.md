# Pi background terminals

Session-scoped background pseudo-terminals for Pi. The extension combines Codex-style PTY input and cursor reads with bounded capture, size-limited private logs, automatic completion delivery, process-group shutdown, and a live Pi control center.

## Model tools

- `bg_start_terminal` — start a long-running or interactive command in a PTY.
- `bg_read_terminal` — read retained or incremental output, with optional long polling.
- `bg_write_terminal` — send input or control characters and collect the response.
- `bg_list_terminals` — list running and settled terminals.
- `bg_stop_terminal` — stop complete process groups with TERM-to-KILL escalation.

`bg_read_terminal` and `bg_list_terminals` are read-only and callable from codemode scripts, so a script can filter a long log down to what matters; the tools that start, write to, or stop processes use `model-only` exposure. Each output response carries a byte cursor; pass it to the next read or write to get only new output. The tools render as compact cards with expandable output, and running terminals appear in the shared **Active work** dock with elapsed time and the latest output line.

`bg_start_terminal` sets `PAGER`, `GH_PAGER` and `GIT_PAGER` to `cat` for the child process. Commands such as `gh repo view` and `git log` print their output and exit without waiting for a pager keypress. Explicit interactive programs still accept input. Manual `/term start` sessions inherit the user's pager settings.

When a model-started terminal exits, its status and a bounded output tail are delivered as a custom message. An idle parent starts a new turn for it; a busy parent receives it, together with any other pending results, just before its run would settle, and the run continues with them. Hosts that treat Pi's `agent_settled` as "done", such as Paseo schedules, therefore never stop between a result and its follow-up turn. The message never appears as user-authored or follow-up input. A terminal stopped with `bg_stop_terminal`, `/term stop`, or the `/term` control center, or whose exit a `bg_read_terminal` call already returned, sends no message, because the caller has already seen how it ended; reading a terminal that is still running does not suppress its later result.

`bg_start_terminal` with `hold: true` keeps the run open after the model's last turn until that terminal exits, then continues with its result, so scheduled runs finish the job before they end. Use it for finite jobs, never servers or watchers. Holds cap at 30 minutes and release early on a new user message, session switches (`/new`, `/resume`, `/fork`), or stopping the terminal with `/term stop` or from `/term`. Pi 1.8.0 does not yet pass an abort signal into `agent_before_settle`, so Escape and `/quit` cannot end an active hold early; the abort takes effect once the terminal exits or the hold cap expires.

## User interface

Press `c` in the list or run `/term clear` to hide all finished terminals, including failures and stopped jobs, from `/term` and `/ps`. This leaves running jobs, messages and retained logs alone. In the detail view, `c` still goes to the program.

`/term`, `/term list`, and `/ps` open the fullscreen control center. `/term start <command>` starts the process and immediately returns to the editor; `/term stop <id> [id…]` stops exact processes. The control center provides:

- live counts and status;
- terminal list with a selected-session inspector;
- live output, elapsed time, dimensions, command, cwd, and full-log size;
- real PTY input: every printable key goes to the process;
- Ctrl+C delivery to the PTY;
- PgUp/PgDn scrolling;
- a two-press Ctrl+X process-stop guard in the detail view.

## Lifecycle and safety

- Maximum eight concurrent terminals and 32 tracked entries.
- Newest 2 MiB retained in memory per terminal.
- Raw output spills to a mode-`0600` file under a mode-`0700` temporary session directory, capped at 64 MiB per terminal.
- Under Node, spill backpressure pauses and resumes the PTY. Bun's terminal API has no pause, so the 64 MiB cap is the only bound there. Reaching the cap stops log growth while retaining the newest live-output tail.
- Pruning an old settled terminal deletes its spill file immediately; session shutdown removes the complete temporary directory.
- Output is sanitized before TUI or model rendering.
- Processes run in their own PTY process group and are stopped on session shutdown, replacement, or reload.
- Shutdown and stop operations are bounded and escalate from SIGTERM to SIGKILL. A stop finishes only when the whole process group is gone, including descendants that outlive the shell and ignore hangup.
- Completion delivery is keyed by terminal id, so each terminal produces at most one result message.
