# Runbook: `pluk attach` fails or leaves a session unmonitored

Use this when `pluk attach` exits non-zero, or exits cleanly but the session is
not being captured, for example no events appear in the log, or the rationguard
watcher is missing or has exited.

Exit codes (see the [README exit-codes table](../README.md#exit-codes) for the
full contract): `0` means `attach` completed (without `--rationguard`, once the
session is created and the CLI is started; with `--rationguard`, when the
watcher exits `0`) — it does **not** by itself mean capture was confirmed or
even wired; `1` means either a hard failure (bad session name, missing
rationguard binary, wedged tmux server) or — only when the caller passed
`--require-capture` — a session that is running but unmonitored (capture not
confirmed, or no pluk binary so the pipe-pane was never wired); `2` means an
unknown flag or invalid flag value. Without `--require-capture` that unmonitored
outcome keeps exit 0 and a stderr warning, so a scripted caller (a supervisor
or agent that checks exit statuses) should pass `--require-capture` to detect
it.

## Who is affected

Anyone who starts a monitored agent with `pluk attach`. A session that is
attached without capture, or whose rationguard watcher has died, keeps running
with no excuse detection and no rebuttals.

## Triage

1. Re-run with `--verbose` and read the stderr trace. It prints the run
   directory, log file, `pipe-pane` command and rationguard command used.
2. Did it stop on a validation error?
   - `Unsafe session name "<name>"`: use only letters, numbers, `_` and `-`.
   - `CLI command cannot be empty` / `Unterminated quote in command arguments`:
     fix the `--command` / `--cli-args` value.
3. Is the session being captured? A `Warning: pluk binary not found, skipping
   pipe-pane attachment` line means the session runs but nothing is logged.
   Attach resolves the watcher binary in three steps — `pluk` or
   `pluk-classify` on `PATH`, else an `npx --yes @hivecommons/pluk@<version>`
   probe pinned to the attaching release, else no pipe-pane — so this warning
   means both lookups failed, and an up-to-60 s pause before it was the npx
   probe timing out (it may download the package from the registry).
   A caller that must detect this without reading stderr passes
   `--require-capture`: attach then exits 1 instead of 0 for this state and
   for an unconfirmed capture, before starting the rationguard watcher.
   ```sh
   command -v pluk
   tmux show-options -t "=<session>:" ; tmux list-panes -t "=<session>:" -F '#{pane_pipe}'
   ls -l "<run-dir>/logs/<session>.jsonl"
   ```
   `pane_pipe` is `1` when the pipe-pane is active. These two tmux checks apply
   to a session on the tmux server; a session [without
   tmux](../README.md#sessions-without-tmux) has no pane — its pipe state is
   the `panePiped` field of its row in `pluk sessions --json`, reported by its
   control socket.
4. With `--rationguard`, is exactly one watcher running for this session?
   `pluk sessions` shows the count in its `RATIONGUARD` column
   (`rationguardWatchers` in `--json`); it should be `1`. To list the processes:
   ```sh
   pgrep -u "$(id -u)" -fa "rationguard.* watch <session>( |$)"
   ```
   For a session without tmux, only the processes whose `--run-dir=` is this
   run dir count: another run dir may hold a session of the same name.
5. Does the tmux server answer for the session's owner?
   ```sh
   tmux has-session -t "=<session>:"
   ```

## Common causes

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `pluk attach` never returns, or exits non-zero with `ETIMEDOUT` | tmux server wedged (accepts the socket but never answers) | Time `tmux list-sessions` and restart the tmux server, see [session-monitoring-failure.md](session-monitoring-failure.md); attach now fails fast with `ETIMEDOUT` instead of hanging; a timeout after `new-session` can leave an orphaned session without capture or CLI, so check `tmux list-sessions` and re-attach (see Recovery) |
| `--backend=libghostty needs crux-session on PATH` | `crux-session` is not installed | Install it from hivecommons/crux, built with `-tags libghostty`, or set `PLUK_CRUX_SESSION_BIN` |
| `could not start a libghostty session: ...` | `crux-session` ran but failed; the rest of the line is its own message (for example a build without `-tags libghostty`, or a run dir path too long for a socket) | Fix what it names; use a shorter `--run-dir` for `invalid argument` |
| `rationguard not found on PATH` | rationguard is not installed | `npm install -g @hivecommons/rationguard`, or pass `--rationguard-bin=COMMAND` / set `PLUK_RATIONGUARD_BIN` |
| `--rationguard-bin / PLUK_RATIONGUARD_BIN command not found or not executable` | Override points at a missing command | Fix the path; the first word of the override must resolve |
| `Failed to start rationguard (<cmd>)` | Binary exists but cannot be spawned | Run `<cmd> --version` directly; fix permissions or `PATH` |
| `could not open a iTerm2 window: <reason>` or `could not open a Terminal window: <reason>` warning | With `--rationguard` on macOS, `osascript` could not open the new window, for example because macOS refused the automation permission; `<reason>` is what `osascript` reported or, when it printed nothing, an error code such as `ENOENT` or `osascript exited with status <n>`. Only the window is missing: attach goes on to start the watcher | Run the command from the `To interact with the agent:` line in another terminal. To get the window back, allow it under System Settings → Privacy & Security → Automation; to skip it, pass `--no-open` |
| `pluk attach --rationguard` on macOS stalls after `opening terminal window` (the line ends with the window description): no watcher banner, no warning, for up to 60 s | `osascript` has not returned: most often the first attach is waiting on the macOS Automation permission dialog ("pluk wants to control iTerm2/Terminal"), which holds the Apple event until answered; less often the terminal app never accepts the event. Attach bounds the opener at 60 s (#805) and then abandons it — the `could not open a ... window: osascript did not answer within 60 s ...` warning fires and the watcher starts anyway, so this stall always ends within 60 s; Ctrl-C also works during it | Answer or allow the dialog (System Settings → Privacy & Security → Automation) and re-run `pluk attach <session> --rationguard` to get the window back, or re-run with `--no-open` to skip the window; either way re-run attach so the watcher (re)starts |
| `rationguard watcher for <session> was killed by <signal>; it is no longer watching the session` or `rationguard watcher for <session> exited with status <n>; it is no longer watching the session` warning | The watcher that this attach started has ended: it failed (its own error, if any, is above the warning), something killed it (for example `SIGKILL` from the out-of-memory killer), or a later `pluk attach <session> --rationguard` stopped it to start its own (normally `SIGTERM`). `attach` then exits with the watcher's status (`1` if a signal killed it). The message is about that one watcher, so it does not say whether the session is still watched | Check the `RATIONGUARD` column of `pluk sessions` (Triage step 4). `1` means another watcher has taken over: do not re-attach. `0` means the session is unmonitored: fix any error shown and re-run `pluk attach <session> --rationguard`. `?` means the count is unknown: list the processes as in Triage step 4 |
| `pluk binary not found, skipping pipe-pane attachment` | Both watcher-binary lookups failed: no `pluk`/`pluk-classify` on `PATH` for the attaching process, and the `npx --yes @hivecommons/pluk@<version>` probe — pinned to the attaching release and bounded at 60 s because it may download the package from the registry — failed or timed out. The warning fires only after both fail, so an up-to-60 s stall before it is that probe, not a hang; when the probe succeeds instead, the watcher runs via npx pinned to the attaching release (see [release-rollback.md](release-rollback.md)) | `npm install -g @hivecommons/pluk`, then re-run `pluk attach <session>` |
| `--require-capture: ... the session is running unmonitored` (exit 1) | The caller passed `--require-capture` and capture was not confirmed: either the verification failure below, or no pluk binary so the pipe-pane was never wired | Same actions as the two rows around this one; the session is already running, so fix the cause and re-run `pluk attach <session>` |
| `capture for <session> was not confirmed` warning | After wiring, `pane_pipe` was not 1 or no fresh session-attributed `stats/watch-<session>.json` appeared within 3 seconds (the `PLUK_VERIFY_TIMEOUT_MS` default; the README's environment table lists the override); the `pluk watch` pipe did not start. The shared `stats/watch.json` does not count: every watcher in the run dir rewrites it, so a live sibling watcher cannot mask this session's dead one | Run the `pane_pipe` and `ls` checks in Triage step 3, check `pluk sessions` (`MONITORING` column), fix the cause and re-run `pluk attach <session>` |
| Session exists but the CLI was not started with the expected flags | Attached to an existing session; `--dangerous` only applies to new sessions | Restart the CLI using the command in the printed warning |
| No events although the pipe-pane is active | Wrong `--cli` classifier for the agent | Re-attach with the right `--cli`; see [session-monitoring-failure.md](session-monitoring-failure.md) |
| Rationguard watcher stops when the terminal closes (`RATIONGUARD` is `0` in `pluk sessions`) | The watcher runs in the attaching terminal, not in the background | Re-run `pluk attach <session> --rationguard`; keep that terminal open (or run it in its own tmux window) |
| Rationguard watcher keeps running after the attach process was killed | The watcher runs as a separate process; attach stops it on SIGINT and SIGTERM, but an attach from an older pluk (no SIGTERM handling) orphaned it | Re-run `pluk attach <session> --rationguard` — it reaps stale watchers for the session before starting a new one |
| Two watchers answer one session | Watcher started by hand alongside `attach` | Re-run `pluk attach`; it stops existing watchers for the exact session name before starting a new one. Two appenders also interleave `<run-dir>/logs/<session>.jsonl`, so `pluk subscribe` reports rising `malformedLines` (see [session-monitoring-failure.md](session-monitoring-failure.md)) |

## Recovery

1. Fix the cause above and re-run `pluk attach <session>` with the same
   options. Re-attaching to an existing session is safe: it re-installs the
   pipe-pane and replaces the session's rationguard watcher.
2. Confirm capture: send the agent a trivial prompt and check that new lines
   reach `<run-dir>/logs/<session>.jsonl`.
3. Confirm detection: the rationguard terminal should print detections, and
   `--rebuttal=send` rebuttals should land (see [send-failure.md](send-failure.md)).
4. If attach worked on the previous release and fails on the current one,
   treat it as a regression: see [release-rollback.md](release-rollback.md) and
   file a postmortem using [postmortem-template.md](postmortem-template.md).
