<p align="center">
  <img src="docs/assets/pluk-logo.svg" alt="Pluk" width="120" height="120">
</p>

# Pluk

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Pluk turns an AI coding agent's terminal output into events, such as “agent is
idle” or “usage limit reached”. Other tools can read these events and decide
what to do. Events are stored as **JSONL**: one JSON record per line.

## Install

Requirements:

- Linux or macOS, the platforms CI tests. Native Windows is not supported:
  pluk drives sessions through tmux or a Unix-domain control socket. Under
  WSL, pluk runs as a Linux program, but CI does not test WSL.
  `npm install` does not check the operating system, so it also succeeds on
  Windows.
- Node.js 22 or newer
- tmux, a tool that keeps terminal sessions running (`attach`, `send` and
  `watch --capture` drive those sessions)
- `pgrep`, for `attach --rationguard` and the `RATIONGUARD` column of
  `pluk sessions` (included with macOS; on Linux, part of `procps`)
- For `--backend=libghostty` only: `crux-session` from
  [Crux](https://github.com/hivecommons/crux) on `PATH`; see
  [Sessions without tmux](#sessions-without-tmux)
- For the live examples, an installed and authenticated coding-agent CLI
  such as Claude Code; pluk does not install or sign in to it for you

```bash
npm install -g @hivecommons/pluk
```

> **Note:** This README describes `main`, which can be ahead of the npm release. Run `pluk version`, then read the README at the matching tag (`https://github.com/hivecommons/pluk/blob/vX.Y.Z/README.md`) for the docs of your installed version.

Optional: install [rationguard](https://www.npmjs.com/package/@hivecommons/rationguard) only if you want `pluk attach --rationguard`. pluk never fetches it for you; without it on `PATH` (or `--rationguard-bin`), `--rationguard` exits with an error.

```bash
npm install -g @hivecommons/rationguard
```

## Quick Start

One command to create a tmux session, start an AI CLI, and attach pluk event capture:

```bash
pluk attach my-agent --cli=claude
```

This does three things:
1. Creates a tmux session named `my-agent`
2. Attaches pluk via `tmux pipe-pane` to classify all terminal output, including start-up output
3. Starts `claude` inside it

> **Note:** For step 2, `pluk attach` resolves the watcher binary it puts on the pipe-pane in three steps: a `pluk` (or `pluk-classify`) already on `PATH`; else `npx --yes @hivecommons/pluk@<version>` pinned to the running release — the probe may download the package from the npm registry, so on a stalled network attach pauses for up to 60 seconds before continuing; else the pipe-pane is skipped with a warning and the session runs without event capture (see [runbooks/attach-failure.md](runbooks/attach-failure.md)). A watcher running via npx keeps running the release that performed the attach until the session is re-attached, which matters during rollbacks — see [runbooks/release-rollback.md](runbooks/release-rollback.md).

To also wire up rationguard for real-time excuse detection (requires rationguard to be installed; see [Install](#install)):

```bash
pluk attach my-agent --cli=claude --rationguard --rebuttal=send
```

This additionally starts `rationguard watch` to detect rationalizations and send rebuttals back.

To attach to an existing tmux session (e.g., one already running goose):

```bash
pluk attach my-agent --cli=goose
```

> **Note:** When attaching to an existing session with `--dangerous`, the CLI may not have permission-skip enabled (the flag only applies when creating a new session). pluk will print a warning with the command to restart the CLI with the right flag. Likewise, `--command`, `--cli-args` and `--dir` only apply when creating a new session; pluk warns when they are passed to an existing one.

By default, pluk attaches to the tmux session. Without `--rationguard`, it attaches in the current terminal. With `--rationguard` on macOS (iTerm2 / Terminal.app), it opens a new terminal window; elsewhere it prints a reattach hint — `tmux attach -t <session>`, or `pluk open <session> --run-dir=<path>` for a [session without tmux](#sessions-without-tmux) — since rationguard runs in the foreground. Use `--no-open` to suppress this: without `--rationguard` the session is left detached and the attach hint is printed instead; with `--rationguard` it suppresses the new window (macOS) or the hint (elsewhere).

## Sessions Without tmux

pluk can also run on sessions hosted by [Crux](https://github.com/hivecommons/crux)'s `crux-session`, which keeps each terminal in [libghostty](https://github.com/ghostty-org/ghostty)'s VT library instead of a tmux server:

```bash
pluk attach my-agent --cli=claude --backend=libghostty   # or PLUK_SESSION_BACKEND=libghostty
pluk open my-agent                                       # connect again; C-b d detaches
```

`crux-session` must be on `PATH` (or named by `PLUK_CRUX_SESSION_BIN`) and built with `-tags libghostty`. Each session is its own process, so it keeps running when the terminal, pluk or whatever started it exits.

The other commands need no backend flag. A session is reachable when its host serves `<run-dir>/sessions/<session>.sock`, and `attach`, `send`, `open`, `sessions` and `watch --capture` use that socket when it exists, and tmux otherwise. So use the same run directory (`--run-dir` or `PLUK_RUN_DIR`) as the session was started with: `pluk send` with another one looks on tmux. A live socket wins over a tmux session of the same name, and a socket owned by another user is ignored.

`subscribe`, the event log and rationguard detection work the same on both. `--rebuttal=send` needs a rationguard release that bundles a pluk with this feature: rationguard sends with its own bundled `pluk-send`, and an older one only knows tmux and prints `Rebuttal delivery failed`. Differences: `--pane` is a tmux target and has no meaning here, and detaching is always `C-b d` whatever your tmux prefix is.

### The control-socket protocol is a compatibility surface

The protocol a session host speaks on its socket — newline-delimited JSON with one request per line (`info`, `type`, `keys`, `capture`, `pipe`, `attach`) and one reply object back (an attached terminal then sends `type` and `resize` lines, which get no reply), specified in [docs/control-protocol.md](docs/control-protocol.md) — plus the socket's path (`<run-dir>/sessions/<session>.sock`) and ownership rules (the invoking user's, or it is ignored) — follows the same additive-only discipline as the [event schema](#event-schema): new operations and reply fields may be added, and existing ones are not removed or reinterpreted, so a host implemented against an older pluk keeps working. The per-backend behavior of `attach`, `send`, `open`, `sessions` and `watch --capture` (which host is used, when one wins over the other, what a dead socket reads as) is part of that surface too. Crux documents the host's side in its [`docs/session-control.md`](https://github.com/hivecommons/crux/blob/main/docs/session-control.md).

## See What's Running

```bash
pluk sessions
```

```
SESSION          CLI       STATE     TMUX  LAST ACTIVITY EVENTS  MONITORING  RATIONGUARD
scanner          claude    working   ●     2s ago        1204    ok          1
helper           claude    idle      ●     45s ago       892     no-pipe     0
goose-exp        goose     idle      ○     3m ago        156     dead        0
quiet            claude    no events ○     unknown       0       dead        0
cap1             claude    no events ●     8s ago        0       capture     0
```

The `TMUX` column (`●` alive, `○` gone) shows whether the session is alive on its host, whether that is a tmux server or a [control socket](#sessions-without-tmux); the text output does not say which, but `pluk sessions --json` does, in each row's `backend` field (`tmux`, `libghostty`, or `unknown` when a live socket did not name itself).

A row with state `no events` is a session whose log exists but has produced no
parseable event yet (a quiet session, or a capture that never started) — it is
listed rather than omitted. Sessions with no log at all are listed too when a
`<run-dir>/stats/watch-<session>.json` snapshot proves a watcher publishes for
them: a session'd `pluk watch --capture` polls tmux and never writes
`logs/<session>.jsonl` (its events go to stdout), so its row — `no events`,
0 events, the snapshot's `updated_at` as last activity — is built from that
snapshot instead. A missing row therefore still means "never attached or
watched under this run dir". When the run dir's `logs/` directory cannot be
read (permissions, a foreign-owned path), `pluk sessions` warns on stderr
naming the directory and exits 1 instead of reporting an empty fleet; a run
dir with no `logs/` directory yet is the normal empty state and exits 0
(unless capture-only sessions left stats snapshots behind).

`EVENTS` (JSON key `eventCount`) counts the event lines still retained in the session's rotated log, not every event the session has produced. It is bounded by `PLUK_LOG_KEEP_LINES` and is reset by each rotation, so it can fall even while the session is busy.

`MONITORING` (JSON keys `panePiped` and `monitoring`) is `ok` when the session's tmux pane has an open pipe-pane (`pane_pipe` is 1) and the session's own `<run-dir>/stats/watch-<session>.json` was updated within the last 60 seconds (twice the watcher's 30 second cadence); when no per-session snapshot exists (a watcher too old to write one) the shared `<run-dir>/stats/watch.json` is the fallback. It is `capture` when the session is alive, no pipe is open, but the session's own snapshot is fresh — a capture-mode watcher, which polls the session and opens no pipe-pane (the shared `watch.json` cannot earn this label: a sibling watcher rewrites it). It is `no-pipe` when the session is alive without a pipe and no fresh snapshot of the session's own, `stale` when the pipe is open but the snapshot that applies is missing or older than that, and `dead` when the session is gone. For a [session without tmux](#sessions-without-tmux) the same values come from its control socket, and the JSON row carries `backend` (for example `libghostty`). The shared `watch.json` is rewritten by every watcher in the run dir, so judging each row on the session's own snapshot keeps a live sibling watcher from masking a hung one; on the fallback, `stale` means no watcher in this run dir is publishing.

After wiring capture, `pluk attach` waits up to 3 seconds for `pane_pipe` to be 1 and for the session's own `stats/watch-<session>.json` to be written after wiring started. The shared `stats/watch.json` does not count here: every watcher in the run dir rewrites it, so a live sibling watcher could otherwise mask this session's watcher never starting. If that does not happen it keeps its exit code, prints a warning pointing to [runbooks/attach-failure.md](runbooks/attach-failure.md) and omits the "Session ready" hint. Pass `--require-capture` to turn that outcome — and the missing-pluk-binary skip that leaves the pipe-pane unwired — into exit 1 with the warning, so a scripted caller that checks the exit status sees the session is running unmonitored instead of a success.

`RATIONGUARD` (JSON key `rationguardWatchers`) is the number of rationguard watcher processes you own for that session, found with the same `pgrep -u <uid> -f` pattern `pluk attach --rationguard` uses to stop stale watchers. For a [session without tmux](#sessions-without-tmux), whose name is only unique within its run dir, both consider only watchers started with the same `--run-dir`. A session attached with `--rationguard` should show `1`: `0` means excuse detection and rebuttals have stopped (most often because the attaching terminal closed) and more than `1` means two watchers answer it. `?` (JSON `null`) means `pgrep` could not be run.

Session logs stay in the run dir after a session ends, so on a long-lived
host the listing eventually includes long-dead sessions. `pluk sessions
--active` lists only sessions still alive, in tmux or behind a control socket (without reading the stale
logs), and `pluk clean --older-than=<days>` prunes ended sessions' logs and
per-session stats snapshots on a retention age — see [Run dir
growth](runbooks/run-dir-growth.md).

## Reference: commands, integration, and event formats

After your first session, use the sections below as needed:
[commands](#cli-commands), [flags](#attach-flags),
[health diagnostics](#health-diagnostics-watch-subscribe),
[library API](#programmatic-api), [event schema](#event-schema), and
[custom patterns](#pattern-file-format).

<details>
<summary>Optional: wire tmux and event capture manually</summary>

## Manual Setup

**Advanced wiring; most users can stay with `attach`.** Data flows from the
agent's tmux pane → `pipe-pane` (tmux's output pipe) → `pluk watch` → a JSONL
log. `pluk subscribe` reads that log from another terminal.
The run directory must be the same in both terminals.

```bash
# 1. Create a tmux session (don't start the CLI yet)
tmux new-session -d -s my-agent

# 2. Attach pluk to capture output before the CLI starts, so start-up
#    output (trust prompts, login, model banner) is classified too
export PLUK_RUN_DIR=/tmp/pluk-run
mkdir -p "$PLUK_RUN_DIR/logs"
tmux pipe-pane -t my-agent "PLUK_RUN_DIR=$PLUK_RUN_DIR pluk watch my-agent --cli=claude >> $PLUK_RUN_DIR/logs/my-agent.jsonl"

# 3. Start the AI agent inside the session
tmux send-keys -t my-agent "claude" Enter

# 4. Subscribe to events (another terminal)
export PLUK_RUN_DIR=/tmp/pluk-run
pluk subscribe my-agent --filter=state_change,rate_limit,error

# 5. Or start rationguard for real-time detection
rationguard watch my-agent --rebuttal=send

# 6. View the agent
tmux attach -t my-agent
```

### Without a session

The session argument of `pluk watch` is optional. Leave it out to classify
output that does not come from a tmux session, such as another program's output
or a saved log:

```bash
agent-command | pluk watch --cli=claude

# the pluk-classify binary is the same command
pluk-classify --cli=claude < saved-output.log
```

Events are written to stdout with `"session":"stdin"`. Compared with a run that
names a session:

- no `logs/<session>.jsonl` is written or rotated (redirect stdout to keep the events)
- the stats snapshot is `<run-dir>/stats/classify.json`, not `stats/watch.json`
- `--diagnostics` lines are labeled `command: "classify"`

`--capture` polls a tmux session rather than reading stdin, so give it a session
name.

### Environment Variables

| Variable | Default | What it does |
|----------|---------|---------------|
| `PLUK_RUN_DIR` | `$XDG_RUNTIME_DIR/pluk`, else `<tmpdir>/pluk-<uid>` | Directory for session metadata and JSONL event logs. The default is volatile storage: `$XDG_RUNTIME_DIR` (`/run/user/<uid>` under systemd) is a tmpfs wiped on reboot and removed on full logout, and `<tmpdir>` (`/tmp`) is tmpfs or age-cleaned by systemd-tmpfiles on many distros, so logs and stats there are silently destroyed by a reboot or full logout. Point `PLUK_RUN_DIR` at persistent storage if you need the logs and stats after the fact (incident forensics, rollback fleet enumeration) |
| `PLUK_LOG_MAX_BYTES` | `10485760` (10 MiB) | Positive integer byte cap for a session's event log: once exceeded, the log is trimmed to the newest lines that fit under it. An invalid value (not a positive integer, e.g. `10MB`) falls back to the default with a one-time stderr warning |
| `PLUK_LOG_FORMAT` | `text` | Set exactly `json` for one `{"ts":"...","level":"info","message":"..."}` JSON object per pluk stderr diagnostic (`ts` is ISO 8601 wall-clock time, so a redirected log can be aligned with an incident timeline); other values retain human-readable text. `--diagnostics` health summaries are always JSON and unaffected by this variable |
| `PLUK_LOG_KEEP_LINES` | `5000` | Positive integer; keep up to this many trailing lines across rotation, within the `PLUK_LOG_MAX_BYTES` cap. An invalid value falls back to the default with a one-time stderr warning |
| `PLUK_LOG_RETENTION_DAYS` | *(unset)* | Positive integer; default retention age in days for `pluk clean`, which prunes the event log and per-session stats snapshot of a session that no longer exists (in tmux or behind a control socket) once the file's mtime is at least this old. Unset or invalid keeps retention off (`pluk clean` then requires `--older-than`) |
| `PLUK_RATIONGUARD_BIN` | *(unset)* | Rationguard command for `pluk attach --rationguard` when it is not on `PATH`; same as `--rationguard-bin` |
| `PLUK_SESSION_BACKEND` | `tmux` | What hosts the sessions `pluk attach` creates: `tmux` or `libghostty`; same as `--backend`, and an invalid value exits 2 the same way |
| `PLUK_STATE_FLUSH_MS` | `3000` | Positive integer; milliseconds a stream-mode `pluk watch` keeps running after stdin EOF so a state verdict still deferred by the debounce is flushed before exit (#453). The default is the 2 s state debounce plus 1 s of clock slack; a smaller value can exit before the verdict resolves and drop it, so this is a knob for test harnesses that spawn `pluk watch`, feed it input and wait for the child to exit, not for production tuning. Unset or invalid keeps the default |
| `PLUK_CRUX_SESSION_BIN` | `crux-session` on `PATH` | The `crux-session` executable that `--backend=libghostty` starts |
| `PLUK_TMUX_QUERY_TIMEOUT_MS` | `5000` | Positive integer milliseconds; bound on every one-shot `tmux` command (`list-sessions`, `list-panes`, `has-session`, `new-session`, `pipe-pane`, `send-keys`, `capture-pane`), so a wedged tmux server fails with `ETIMEDOUT` instead of hanging pluk. An invalid value falls back to the default with a one-time stderr warning |
| `PLUK_CONTROL_TIMEOUT_MS` | `5000` | Positive integer; bound in milliseconds on the `control-client` child process that serves the synchronous control-socket helpers. It is a backstop that only fires when the child itself hangs, so it is enforced to sit at least 1000 ms above `PLUK_CONTROL_CALL_TIMEOUT_MS`: an override closer to (or below) the call bound is raised to call + 1000 with a one-time stderr warning, so the parent never kills the client child before it can report a host's own failure. An invalid value falls back to the default with a one-time stderr warning |
| `PLUK_CONTROL_CALL_TIMEOUT_MS` | `4000` | Positive integer milliseconds; how long a single request to a session's control-socket host may go unanswered before pluk reads the host as wedged, failing with `session control timed out` instead of hanging. The same bound covers the `pluk open` attach handshake up to its reply line. The default deliberately sits below `PLUK_CONTROL_TIMEOUT_MS`, and that ordering is enforced: `PLUK_CONTROL_TIMEOUT_MS` is raised automatically if an inverted pair of overrides would break it. An invalid value falls back to the default with a one-time stderr warning |
| `PLUK_CONTROL_MAX_REPLY_BYTES` | `4194304` | Positive integer bytes; cap on one control-socket reply (and on the `attach` reply header up to its newline) before pluk drops the connection and fails the call with `ECONTROLTOOBIG`, so a host that streams an unending reply cannot grow pluk's memory without bound — the per-request idle timeout never fires while data keeps arriving. The only large honest reply is a `capture`, which is screen-sized, so the default sits far below the 64 MiB bound of the batch helpers' child process. An invalid value falls back to the default with a one-time stderr warning |
| `PLUK_VERIFY_TIMEOUT_MS` | `3000` | Positive integer milliseconds; how long `pluk attach` waits after wiring `pipe-pane` for the capture pipeline to confirm itself (the watcher's per-session stats snapshot) before warning that capture was not confirmed (`--require-capture` turns that into exit 1). An invalid value falls back to the default with a one-time stderr warning |
| `NO_COLOR` | *(unset)* | When set, `pluk --help`, `pluk sessions`, `pluk patterns` and all stderr diagnostics are written without ANSI colour codes even on a TTY (colour is already off when the stream is not a TTY) |

`PLUK_LOG_MAX_BYTES`, `PLUK_LOG_KEEP_LINES` and `PLUK_LOG_FORMAT` are read by the `pluk watch` that writes the log, and so are `PLUK_CONTROL_CALL_TIMEOUT_MS`, `PLUK_CONTROL_MAX_REPLY_BYTES` and `PLUK_TMUX_QUERY_TIMEOUT_MS` (the watcher's capture polls honor all three). `tmux pipe-pane` runs that watcher under the tmux server's environment, not your shell's, so `pluk attach` forwards all six on the pipe-pane command line (alongside `PLUK_RUN_DIR`) when they are set in the shell that runs it. When wiring `pipe-pane` by hand as above, prefix them onto the command yourself, e.g. `"PLUK_RUN_DIR=$PLUK_RUN_DIR PLUK_LOG_MAX_BYTES=1000000 pluk watch ..."`.

`PLUK_LOG_RETENTION_DAYS` is different: it is read by `pluk clean`, a command you (or your scheduler) run in your own shell, so `attach` never forwards it to the pipe-pane watcher. `attach` forwards neither `PLUK_STATE_FLUSH_MS` — it is a test-harness knob, and a production watcher should keep the full flush window — nor `PLUK_CONTROL_TIMEOUT_MS`, which bounds the batch helper that only `pluk`'s own commands (`send`, `open`, `sessions`, `clean`) spawn, never the watcher.

The four `..._TIMEOUT_MS` variables exist so the test suite (and an operator diagnosing a slow host) can shorten pluk's bounded waits without rebuilding; their defaults are pinned in `test/timeout-env-overrides.test.js`. An invalid value falls back to the default with a one-time stderr warning, like the log knobs above. Setting one below the time a healthy tmux server or session host needs makes pluk read that host as wedged, so leave them unset unless you are diagnosing one.

</details>

## CLI Commands

| Command | What it does |
|---------|-------------|
| `pluk attach <session>` | Create tmux + start CLI + wire pluk (+ rationguard) |
| `pluk open <session>` | Connect this terminal to a running session (`C-b d` detaches) |
| `pluk sessions` | List active pluk-monitored sessions (`pluk ls` is an alias) |
| `pluk subscribe <session>` | Tail a pluk JSONL log (like `tail -f`) |
| `pluk watch [session]` | Classify stdin line-by-line (`pluk classify` is an alias) |
| `pluk send <session> --text="..." --enter` | Send text to a session |
| `pluk clean --older-than=<days>` | Prune the event logs and per-session stats snapshots of ended sessions older than the retention age (a session still alive, in tmux or behind a control socket, is never pruned), and the control sockets (`sessions/<session>.sock`) that killed hosts left behind; the age defaults to `PLUK_LOG_RETENTION_DAYS` |
| `pluk patterns --cli=claude` | Show loaded patterns for a CLI |
| `pluk version` | Print the installed version |
| `pluk <command> --help` / `-h` | Show usage (works after any subcommand). `--help` is always a help request; `-h` is too, except inside `pluk send`, where it is message text once the session is known (after the leading session name, or anywhere on the line when `--session=` is given) |

Unknown, misspelled, or wrong-subcommand `--flags` exit 2 (`unknown flag --name for "pluk <cmd>" (see pluk <cmd> --help)`) instead of being silently ignored. For example, `pluk sessions --cli=claude` is rejected: `--cli` belongs to `attach`, `watch`, and `patterns`, not `sessions`. Run `pluk --help` for the per-command flag lists.

Value flags reject empty or whitespace-only values with exit 2 (`--<flag> requires a non-empty value`) instead of silently reinterpreting them. For example, `--pane=" "` and `--rationguard-bin=" "` are rejected. The one exception is `--run-dir=`, where empty or whitespace-only means "use the default run dir" (so `--run-dir="$PLUK_RUN_DIR"` works with the variable unset).

An unknown *command* is not a flag error: `pluk frobnicate` prints `Unknown command: frobnicate` plus the usage and exits **1** — a different code than the exit 2 an unknown flag produces, so a wrapper script can tell a mistyped command from a mistyped flag. Missing required positionals (a session for `attach`, `subscribe`, `send` and `open`; text for `send`) exit 1 too, as does every runtime failure.

### Exit codes

The whole contract in one place, for supervisor and wrapper-script authors (also shown by `pluk --help`):

| Exit | When |
|------|------|
| 0 | Any command that completes successfully — including `pluk` with no arguments or `--help` (usage only), `sessions` on a run dir whose `logs/` directory does not exist yet (the normal empty state), `watch` with an unknown `--cli` (warns and emits only `raw_output`), `watch`/`subscribe` stopped by SIGINT or SIGTERM, `attach` without `--rationguard` once the session is wired, and `subscribe` whose stdout reader closed the pipe (EPIPE — the consumer got what it wanted) |
| 1 | Unknown command (`Unknown command: <name>` plus usage — not 2, so a wrapper can tell a mistyped command from a mistyped flag) |
| 1 | Missing required positional: `attach`, `subscribe`, `send` or `open` without a session, `send` without text |
| 1 | `open`: not attached from a terminal (`cannot attach: not a terminal`) — otherwise the attach client's own exit status is forwarded |
| 1 | `attach`: an unsafe session name, a CLI or tmux startup failure, `--dir` that is not an existing directory, `--rationguard` with no runnable rationguard — or, once the watcher is running, the watcher's own exit code is forwarded |
| 1 | `subscribe`: the log cannot be opened, a `--stall-after` breach, a rotation gap with `--exit-on-gap`, a sustained lag with `--exit-on-lag`, or a stdout write failure other than EPIPE |
| 1 | `watch --capture`: sustained capture failure on the session's host — `tmux capture-pane` or its control socket (60 consecutive failed polls or 60 s, whichever comes first) |
| 1 | `watch --stall-after` (session-less): the classify pipe breached its own objectives for the stall window — a rising `classifyErrors`/`inputErrors`/`emitErrors`/`outputErrors`, a degraded pattern set, or a `stats/classify.json` it could not rewrite for 60 s |
| 1 | `sessions`: the run dir's `logs/` directory exists but cannot be read (table and `--json` alike) |
| 1 | `send`: the send failed (rejected by tmux or by the session's control socket) |
| 1 | `clean`: at least one selected file could not be removed, or `logs/`, `stats/` or `sessions/` could not be listed |
| 1 | `clean`: `tmux list-sessions` timed out, so live sessions are unknown and nothing is removed |
| 1 | Any unexpected error caught at the top level (reported on stderr) |
| 2 | Unknown, misspelled, or wrong-subcommand `--flag` |
| 2 | A value flag with an empty or whitespace-only value (except `--run-dir=`), a bare value-taking flag without `=<value>`, or a boolean flag given a non-`true`/`false` value |
| 2 | Invalid flag values: `--filter` with an unknown or empty event type, `--diagnostics` or `--stall-after` not a positive number of seconds, `--stall-after` on a session'd `watch` (it monitors the session-less classify pipe; use `pluk subscribe <session> --stall-after` instead), `--capture` not a positive integer of milliseconds, `--rebuttal` other than `log`\|`send`, `--command`/`--cli-args` with an unterminated quote, `--backend` other than `tmux`\|`libghostty` (or an invalid `PLUK_SESSION_BACKEND`), `clean --older-than` not a positive integer |
| 2 | `clean` with neither `--older-than` nor a positive integer `PLUK_LOG_RETENTION_DAYS` |

### Attach Flags

| Flag | What it does |
|------|-------------|
| `--cli=claude` | CLI type: `claude`, `copilot`, `gemini`, `goose`, `codex`, `aider`, `omp`, `bob` |
| `--command=<cmd>` | Override the CLI command/executable to launch (instead of the default resolved from `--cli`); combines with `--cli-args` |
| `--rationguard` | Start rationguard watcher alongside pluk (requires `rationguard` on `PATH` — `npm install -g @hivecommons/rationguard` — or `--rationguard-bin`; pluk never fetches it from the registry implicitly) |
| `--rationguard-bin=<cmd>` | Explicit rationguard command to run instead of the one on `PATH`, e.g. `--rationguard-bin='npx --yes @hivecommons/rationguard@0.13.0'` (also `PLUK_RATIONGUARD_BIN`); the flag is ignored with a warning without `--rationguard` |
| `--rebuttal=log\|send` | Log rebuttals or auto-send them when rationguard detects excuses; other values exit with code 2 before attaching. Ignored with a warning without `--rationguard` |
| `--dangerous` | Skip CLI permission prompts (`--dangerously-skip-permissions` for claude, `--allow-all-tools` for copilot, `--full-auto` for codex, `GOOSE_MODE=auto` for goose, `--approval-mode yolo` for omp, `--approval-mode yolo` for bob, `--yolo` for gemini, `--yes-always` for aider) |
| `--backend=tmux\|libghostty` | What hosts a new session (default `tmux`, or `PLUK_SESSION_BACKEND`); other values exit with code 2. An existing session stays on its host; see [Sessions without tmux](#sessions-without-tmux) |
| `--dir=/path` | Working directory for the agent (must be an existing directory) |
| `--cli-args="..."` | Extra arguments to pass to the CLI |
| `--no-open` | Don't attach: without `--rationguard`, leave the session detached and print the attach hint; with `--rationguard`, don't open a new window (macOS) or print the hint (elsewhere) |
| `--no-raw` | Suppress `raw_output` events from the watcher `attach` starts (on by default for `attach`, unlike plain `pluk watch`, which requires `--include-raw` to emit them) |
| `--require-capture` | Exit 1 when capture is not confirmed — the post-wire verification failed, or no pluk binary was found so the pipe-pane was never wired — instead of warning and exiting 0. The session keeps running either way; this only makes the unmonitored state visible to a caller that checks the exit status (a script, supervisor or agent wiring monitored sessions). With `--rationguard`, attach exits before starting the watcher. Off by default |
| `--verbose` | Show debug output |

### Watch, Subscribe, Sessions and Clean Flags

| Command | Flag | What it does |
|---------|------|-------------|
| `watch` | `--cli=claude` | CLI whose patterns classify the output; if no pattern set exists for the name (and none in `--patterns-dir`), pluk warns once on stderr and emits only `raw_output` (exit 0). `pluk patterns --cli=<name>` reports `no pattern set for <name>` and lists the available names |
| `watch` | `--filter=type1,type2` | Emit only the listed event types (also accepted by `subscribe`); unknown or empty entries exit 2 |
| `watch` | `--include-raw` | Also emit `raw_output` events |
| `watch` | `--capture[=ms]` | Instead of reading stdin, poll `tmux capture-pane` (or the session's control socket) and classify each whole rendered frame; useful for TUIs whose pipe-pane stream has no line feeds. Interval in milliseconds (positive integer), default `1000`. With `--include-raw`, `raw_output` `data.line` is the ANSI-stripped screen truncated to its first 1000 graphemes. Exits 1 with a stderr error after 60 consecutive failed polls or 60 s of continuous capture failure |
| `watch` | `--pane=<target>` | tmux pane to poll in `--capture` mode (defaults to the session name); emitted events carry it in their `pane` field |
| `watch` | `--patterns-dir=<dir>` | Load pattern files from this directory; a missing or unreadable `<cli>.patterns` is reported once on stderr and the bundled set is used |
| `watch` | `--stall-after=<secs>` | Session-less classify pipe only (`pluk watch` with no session positional, or the `pluk-classify` bin): exit 1 once the pipe has breached its own classify objectives for this long, so a stdout-only supervisor can restart it on exit status — the same alarm `pluk subscribe --stall-after` gives the session'd pipeline. The breaches: an error counter (`classifyErrors`, `inputErrors`, `emitErrors`, `outputErrors`) that rose over the stall window (one rise is enough), `detectorsDisabled` above 0 or a `patternsSource` fallback from the configured `--patterns-dir` (the stderr warning a stdout-only consumer never sees, turned into an exit), or a `stats/classify.json` the pipe has been unable to rewrite for 60 s (two missed 30 s writes). A quiet pipe never triggers it: the conditions are degradations, not silence. Rejected with exit 2 on a session'd `pluk watch` — use `pluk subscribe <session> --stall-after` there. Off by default |
| `patterns` | `--patterns-dir=<dir>` | Show the patterns loaded from this directory (same lookup and stderr warning as `watch`) |
| `subscribe` | `--from-beginning` | Replay the existing log from the start instead of only new lines |
| `subscribe` | `--stall-after=<secs>` | Exit 1 with an error when no new bytes arrive for this long and the publisher is not healthy. Health is checked against the session's own `stats/watch-<session>.json` (older than 60 s, missing, its `pid` not running, attributed to another session, or its `captureFailures` (at least 10 failed polls in an unbroken run of snapshot reads where nearly every polled frame failed, so scattered transient failures never count), `emitErrors`, `classifyErrors`, `inputErrors`, `outputErrors` or `logRotationFailures` rising between reads: a watcher discarding its input, classified events or sink writes, swallowing output and process faults, or a session log that can no longer be rotated and grows without bound), or the session's tmux pane having no pipe-pane open while tmux is alive — the same fact the `MONITORING` column of `pluk sessions` reports as `no-pipe`: a stream-mode watcher stays fresh, live and error-free in that state while no input can ever reach it, and only tmux answering that the session is alive and unpiped counts (a capture-mode watcher, `framesPolled` above 0, is exempt since it polls `tmux capture-pane` instead; a session with a live [control socket](#sessions-without-tmux) is judged on the `piped` field of its host's `info` reply instead of tmux, and a host that does not answer proves nothing); with no per-session snapshot it falls back to the shared `stats/watch.json`, which every watcher in the run dir replaces, so there a live sibling watcher can mask a dead one. Also an error when input matches no pattern: a flat `patternMatches` total while `linesSeen` advances for a further full stall window, meaning the monitored CLI's output format drifted (stream mode only, since a capture watcher's `framesPolled` rises on every poll and proves no input; a brief burst of unmatched tool output does not trigger it)., or when lines keep arriving for this long but none are well-formed pluk events (`malformedLines` rising — a corrupt log or a second writer interleaving it), or when every arriving line is from a newer schema version (`unknownVersionLines` rising with no well-formed event this pluk can read in between — the subscriber is older than the watcher writing the log, so all of the session's events are skipped while the log stays fresh and never silent; readable events arriving between the skips restart the window, so a bump's overlap window never trips it). Also an error when the publisher's snapshot shows a degraded pattern set that has persisted for the stall window — `detectorsDisabled` above 0, or a `patternsSource` fallback while the snapshot's `patternsRequested` says a `--patterns-dir` was passed — judged on the subscriber's own snapshot tick rather than only after silence, because a busy session with a disabled detector never goes quiet and its surviving detectors keep `patternMatches` rising while events of the affected type are silently never emitted. A quiet but healthy publisher never triggers it. Off by default |
| `subscribe` | `--exit-on-gap` | Exit 1 with an error the moment a log rotation gets ahead of the subscriber (`rotationGaps` rises: its last delivered line was rotated away, so the lines in between were never delivered). The kept tail is still delivered first; restart with `--from-beginning` to replay the whole log. Off by default |
| `subscribe` | `--exit-on-lag=<bytes>` | Exit 1 with an error when `bytesBehindTail` stays above `<bytes>` without dropping back to it for the `--stall-after` window (30 s when `--stall-after` is not set): the subscriber is alive but draining slower than the log grows, so events arrive late and lines are lost once the lag passes the kept rotation tail. A missing reading (tail not started, log not stat-able) never counts. `0` breaches on any sustained lag. Off by default |
| `subscribe` | `--verbose` | Show debug output |
| `sessions`, `subscribe`, `watch`, `send`, `clean` | `--run-dir=<path>` | Run directory to use (overrides `PLUK_RUN_DIR`); `attach` and `open` accept it too |
| `sessions` | `--json` | Print the session list as JSON instead of a table, as an object `{"sessions":[...]}` that also carries a `tmuxError` string when `tmux list-sessions` failed (tmux missing or the server down, so every tmux-hosted row reads as not tmux-alive; a session behind a live control socket keeps its own liveness, and the key is absent when no tmux read was needed or the read was healthy), so a consumer can tell "all sessions dead" from "tmux unreachable"; a `controlError` string does the same for control-socket hosts that did not answer (absent when all were reachable); exits 1 (with `{"sessions":[]}` on stdout and a stderr warning) when the run dir's `logs/` directory cannot be read |
| `sessions` | `--active` | List only sessions that still exist, in tmux or behind a control socket; ended sessions' logs are skipped without being read, so the listing stays cheap on a run dir that has accumulated stale logs |
| `clean` | `--older-than=<days>` | Positive integer retention age: a session's log and per-session stats snapshots (`stats/watch-<session>.json`, `stats/subscribe-<session>.json`) are pruned only when the session is neither in tmux nor behind a control socket **and** the file's mtime is at least this many days old. A control socket `sessions/<session>.sock` is pruned only when it is a socket owned by you, its mtime is at least this old **and** it refuses connections (its host was killed); one that answers or times out is kept. Defaults to `PLUK_LOG_RETENTION_DAYS` when that is set to a positive integer; with neither, `pluk clean` exits 2 rather than guess an age |
| `clean` | `--dry-run` | Report which files a real run would prune, and the kept count, without deleting anything |
| `clean` | `--json` | Print the prune result as JSON (`runDir`, `olderThanDays`, `dryRun`, `pruned` paths, `kept`, `failures`) instead of a summary line; exit 1 when any file could not be removed or `logs/`, `stats/` or `sessions/` could not be listed |

### Health diagnostics (`watch`, `subscribe`)

<details>
<summary>Operator reference: counters and diagnostics intervals</summary>

`pluk watch` and `pluk subscribe` deliberately swallow input errors,
output-sink write failures, absorbed exceptions and malformed log lines so the pipe-pane process never dies. `pluk subscribe`
only tails the JSONL log and never runs `capture-pane` itself; with
`--stall-after` it detects a capture-mode watcher that cannot read its pane,
and a live session with no pipe open, as reported by its control-socket host
or else by tmux (a stream-mode watcher that is healthy but inputless).
`pluk watch --capture` tolerates
failed polls only up to a bound: after 60 consecutive failures or 60 s of
continuous failure it exits 1, so supervisors should treat that exit as a tmux
dependency failure and restart it. To
tell a healthy quiet session from one that is repeatedly failing, add
`--diagnostics[=secs]` (default every 60 s); the value must be a positive number
of seconds (at most 2147483, the `setInterval` limit), or omitted to use the
default—anything else is rejected with exit 2.
It writes one JSON line per period, plus a final one on exit, to **stderr** —
stdout stays pure event JSONL:

```json
{"pluk_diagnostics":1,"command":"watch","pid":4213,"ts":"2026-12-21T06:52:10.000Z","uptime_s":120,"final":false,"linesSeen":842,"framesPolled":0,"captureFailures":0,"classifyErrors":0,"inputErrors":0,"eventsEmitted":31,"emitErrors":0,"outputErrors":0,"eventsFiltered":4,"patternMatches":{"IDLE_PATTERN":8,"WORKING_PATTERNS":22,"RATE_LIMIT_PATTERN":0,"LOGIN_PATTERN":0,"TRUST_DIALOG_PATTERN":0,"BYPASS_PATTERN":0,"TOOL_START_PATTERN":0,"TOOL_END_PATTERN":0,"ERROR_PATTERN":1,"MODEL_PATTERN":0,"SESSION_END_PATTERN":0},"classifierMisses":780,"statsWriteFailures":0,"diagnosticsWriteFailures":0}
```

Only fixed counter categories are reported — never the session name, raw
terminal output or any other user-provided value — and nothing is sent off-box.
Each line also carries `ts`, the ISO 8601 wall-clock time it was written, so a
redirected stderr stream can be aligned with an incident timeline, and `pid`,
the reporting process's own id, exactly as the stats snapshots publish it —
not user-provided — so health lines from several pluk processes sharing one
redirected stderr can be attributed to the process that wrote them and joined
with its `stats/<command>-<session>.json`.
The `watch` line also carries the classification coverage counters —
`classifierMisses`, plus `patternMatches` with one fixed key per detector —
with the same keys and semantics as the stats snapshot described below, so a
pattern-drift incident (input flowing while no detector matches: `linesSeen`
rising, every failure counter flat, `classifierMisses` climbing) is visible in
the health stream itself instead of only by polling the stats file (#655).
For `subscribe`, `logRotations` counts resumes after an in-place log rotation
and `rotationGaps` counts the ones where the last delivered line had already
been rotated away, so lines in between were never delivered.
`bytesBehindTail` is the delivery-lag signal: bytes written to the log but
not yet read, sampled when the line is written. It is 0 when caught up and
`null` before the tail has started or when the log cannot be stat'd; a value
that stays above 0 while the log grows means the subscriber is alive but
draining slower than the writer, so events are delivered late while every
other counter stays healthy.

`unknownVersionLines` counts events skipped because their `v` is newer than
this build reads (see [Schema version bumps](#schema-version-bumps)): the
subscriber warns once on stderr and keeps tailing, and `--stall-after` (when
set) exits 1 once the skips persist for a whole stall window with no
well-formed event this pluk can read in between.

Both commands also count `diagnosticsWriteFailures`, failed writes of the
process's stderr itself, in every `--diagnostics` line (and in every watch,
subscribe and classify stats snapshot below): above 0, the reader of pluk's
stderr — the wrapper, service manager or log shipper that spawned it — went
away, so the health lines and warnings are being lost while the process keeps
running (stdout events are unaffected); restart whatever reads stderr (#649).
The same counters are available programmatically via `watch(...).stats()` and
`Subscriber#stats()` — except `diagnosticsWriteFailures` and
`statsWriteFailures`, which the CLI tracks itself and reports only in its
`--diagnostics` lines and stats snapshots, so they are absent from the
library `stats()` results. Library callers of `startDiagnostics` that pass a finite
period above 2147483.647 seconds (about 24.9 days) have it capped at that value
to stay within Node's timer limit; the CLI rejects out-of-range values as
described above.

`pluk watch <session>` also publishes `<run-dir>/stats/watch.json` initially,
every 30 seconds, and on normal exit, without requiring `--diagnostics`.
A watcher started with a session additionally publishes the same counters to
`<run-dir>/stats/watch-<session>.json`, attributed to that session via a
dedicated `session` field; `subscribe --stall-after` reads that per-session
snapshot, so a sibling watcher sharing the run dir cannot mask a dead
publisher. It includes the existing health counters plus `patternMatches` and
`classifierMisses`, and `logRotations` / `logRotationFailures`: in-place
session log rotations done, and rotation attempts that threw (for example an
unwritable or unreadable log, or one past Node's single-read buffer limit —
a `PLUK_LOG_MAX_BYTES` above that limit keeps the log growing while every
rotation check fails the same way). Failures stay off stderr, so a rising
`logRotationFailures` is the only sign that the log is no longer bounded by
`PLUK_LOG_MAX_BYTES`
(`pluk subscribe --stall-after=<secs>` treats exactly that rise as a dead
publisher and exits 1).
`statsWriteFailures` counts failed writes of this file itself (for example an
unwritable run dir), also shown in `watch --diagnostics`: when it is above 0, a
stale `updated_at` means the watcher cannot write, not that it died.
`diagnosticsWriteFailures` counts failed writes of the process's stderr (the
reader of pluk's stderr went away), also shown in `watch --diagnostics`: when
it is above 0, the health lines and warnings themselves are being lost while
the watcher keeps classifying — restart whatever reads stderr.
The snapshot also carries the pattern-set provenance — `patternsSource`,
`detectorsDisabled` and `patternsRequested` (whether a `--patterns-dir` was
passed): a fallback to the bundled set after a mistyped `--patterns-dir`, or a
detector disabled by an invalid regex, is otherwise visible only on stderr,
which `tmux pipe-pane` discards; `pluk subscribe --stall-after` treats either,
persisted for the stall window, as a breach.
The pattern keys are the fixed keys in the
[pattern file format](#pattern-file-format), including `WORKING_PATTERNS`.
Matches count detector hits before event filtering and debounce, so repeated
idle/working evidence counts even when no new event is emitted. A nonblank
line matching no detector counts as a miss; blank lines and suppressed state
matches do not. Capture mode counts each polled frame's nonblank lines and
checks only idle, working and trust-dialog detectors, as its classifier does.
Library callers can inspect these additional counters with
`watch(...).classificationStats()`; `stats()` remains unchanged.

`pluk watch` with no session positional — the `pluk-classify` bin, the form
`@hivecommons/rationguard` invokes from its bundled dependency — publishes
the same counters to `<run-dir>/stats/classify.json` initially, every
30 seconds, and on normal exit, including `patternsSource` and
`detectorsDisabled`: a `--patterns-dir`
fallback to the bundled set, a detector disabled by an invalid regex, and
events lost to a closed output pipe (`outputErrors`, `emitErrors`) are
otherwise visible only on stderr, which a stdout-only consumer never sees,
while the pipe still exits 0. It deliberately does not write the shared
`stats/watch.json`: that file is the freshness fallback for session'd
watchers, and a session-less writer would mask a dead watcher there. The
session-less pipe has no log file, so its snapshot carries no
`logRotations` / `logRotationFailures`. `diagnosticsWriteFailures` in this
snapshot marks the opposite loss: the reader of the pipe's own stderr went
away, so those warnings and `--diagnostics` lines are lost while the pipe
keeps classifying — restart whatever reads its stderr. Its `--diagnostics`
health lines likewise label themselves `command: "classify"`, never
`"watch"`, so a redirected stderr stream never attributes the pipe's health
to a watcher.

The snapshot is poll-only, so a supervisor that cannot read it — a
stdout-only consumer like the rationguard watcher — can run the pipe with
`--stall-after=<secs>`: the pipe monitors its own objectives above and exits
1 once a breach has persisted that long (an error counter that rose over the
window, a degraded pattern set, or a snapshot it has been unable to rewrite
for 60 s), so the supervisor restarts it on exit status exactly as
`pluk subscribe --stall-after` does for the session'd pipeline (see
[runbooks/session-monitoring-failure.md](runbooks/session-monitoring-failure.md)).

`pluk subscribe <session>` likewise publishes `<run-dir>/stats/subscribe.json`
initially, every 30 seconds, and on exit, without requiring `--diagnostics`.
A subscriber started with a session additionally publishes the same counters
to `<run-dir>/stats/subscribe-<session>.json`, attributed to that session via
a dedicated `session` field; the shared file is replaced by every subscriber
in the run dir, so its freshness only proves that *some* subscriber is alive —
the per-session twin is what lets an operator (or a supervisor script) check
one subscriber without a live sibling masking a dead one.
It holds every `Subscriber#stats()` counter (`linesRead`, `malformedLines`,
`unknownVersionLines`, `eventsFiltered`, `eventsEmitted`, `logRotations`,
`rotationGaps`, `bytesBehindTail`), so
a subscriber started by another process can be inspected without restarting it
or finding where its stderr goes.
`statsWriteFailures` counts failed writes of this file itself (for example an
unwritable run dir), also shown in `subscribe --diagnostics`: when it is above
0, a stale `updated_at` means the subscriber cannot write its stats, not that
it is stuck.
`diagnosticsWriteFailures` counts failed writes of the process's stderr (the
reader of pluk's stderr went away), also shown in `subscribe --diagnostics`:
when it is above 0, health lines and warnings are being lost while the
subscriber keeps tailing — restart whatever reads stderr.

The shared tmux send seam publishes `<run-dir>/stats/send.json` after each
send-keys attempt, including attach's CLI launch. `tmuxSendFailures` counts
failed attempts in that process; a fresh successful send process writes zero.
The cumulative `sendAttemptsTotal` and `sendFailuresTotal` carry over from the
previous snapshot under a short-lived lock in `stats/`, so concurrent senders
(a rebuttal racing a manual send) each add to the totals; when acquisition of
that lock gives up instead — an unremovable stale lock, sustained contention,
or a stats dir that cannot be probed — the update runs unserialized, so sends
overlapping that window may have been dropped from the totals. A give-up is
marked by `lockGiveups` (latest-invocation, like `statsWriteFailures`) and a
`could not acquire the stats lock` warning on the sending process's stderr;
above 0 (or a warning printed), the totals are a lower bound. A snapshot
written after an unreadable predecessor carries `sendTotalsReset` to mark
that the totals restarted from zero.
`statsWriteFailures` counts writes of this file that failed in that process,
and a failed write also prints a `could not write stats/send.json` warning to
the sending process's stderr, so a supervisor capturing it can tell a stale
snapshot from transport health.
Sends to a session without tmux go through the same counters.
`pluk send` resolves the directory from `--run-dir`, else `PLUK_RUN_DIR`, else
the default, while attach uses its selected run directory. A watcher does not
send tmux keys.

Each file is a **latest process snapshot**, not an aggregate across processes
or sessions. Concurrent writers replace the same fixed file; use a separate
run directory per watcher when all watchers need to be scraped independently,
or read the per-session `watch-<session>.json` and `subscribe-<session>.json`
twins, which are attributed to exactly one watcher or subscriber.
`pluk_stats: 1`, `command`, `pid` and `updated_at` identify the schema, writer
and last update; counters reset when that process starts. No counter labels
contain session names, paths, CLI names or raw output — the per-session
snapshot's `session` field and filename are its attribution, like
`logs/<session>.jsonl` beside it. Snapshots use private
0700 directories and 0600 files, replace complete JSON atomically, and retain
one file per command plus one per attributed watcher or subscriber. Files
remain after exit; check `updated_at` for freshness.
The shared `stats/` snapshots are bounded to one file per command, but the
per-session snapshots and session logs accumulate with every ended session;
`pluk clean` is the retention mechanism for both (see
[run-dir-growth.md](runbooks/run-dir-growth.md)).
Sessionless or unsafe-session watches skip filesystem snapshots. Writes are
best effort: an unsafe or unwritable run directory never interrupts events or
sending. Nothing is sent to an external backend.

</details>

## Programmatic API

This example enables automatic messages and skips the launched CLI's permission
prompts. Both are optional: omit `rebuttal: 'send'` and
`dangerouslySkipPermissions: true` for a detection-only setup with normal
permission checks. Only bypass prompts in an environment you have deliberately
isolated and authorized.

```typescript
import { Classifier, getPatterns, subscribe, watch, discoverSessions, attach, send } from '@hivecommons/pluk';

// One-command setup: tmux + CLI + pluk + rationguard
attach({
  session: 'my-agent',
  cli: 'claude',
  rationguard: true,
  rebuttal: 'send',
  dangerouslySkipPermissions: true,
});

// Send text to a tmux session
send({ session: 'my-agent', text: 'check the build', enter: true });

// Discover running sessions
const sessions = discoverSessions('/tmp/pluk-run');
for (const s of sessions) {
  console.log(`${s.session}: ${s.cli} (${s.state}, ${s.lastActivityAgo})`);
}
// discoverSessionsWithStatus() returns the same list plus the read status, so
// "nothing is monitored" can be told from "the run dir cannot be read":
// const { sessions, logsDirError, tmuxError, controlError } = discoverSessionsWithStatus('/tmp/pluk-run');

// Classify individual lines
const patterns = getPatterns('claude');
// Optional third argument: called when a --patterns-dir file is missing and
// pluk falls back, or when a custom regex fails to compile (silent if omitted)
const custom = getPatterns('claude', './my-patterns', (msg) => console.warn(msg));
const classifier = new Classifier({ session: 'my-agent', patterns });
const event = classifier.classify('● Read main.go');
// → { type: 'tool_call_started', data: { tool: 'Read', ... } }

// Subscribe to a JSONL log file (tail -f behavior)
const sub = subscribe('my-agent', (event) => {
  console.log(event.type, event.data);
}, { filter: ['rate_limit', 'error'] });
sub.on('error', (err) => console.error(err)); // e.g. log file never appeared

// Watch stdin for events
const watcher = watch({
  session: 'my-agent',
  cli: 'claude',
  patternsDir: './my-patterns',   // optional
  onWarn: (msg) => console.warn(msg), // optional: same warnings as getPatterns's callback
  onEvent(event) {
    if (event.type === 'rate_limit') {
      console.warn('Rate limited!', event.data.message);
    }
  },
});

// Capture mode (mode: 'capture') polls tmux capture-pane and stops itself
// after sustained failures: `captureFailureExitCount` consecutive failed polls
// (default CAPTURE_FAILURE_EXIT_COUNT = 60) or `captureFailureExitMs` of
// continuous failure (default CAPTURE_FAILURE_EXIT_MS = 60000). Both constants
// are exported. The watcher then stops silently unless you pass
// `onCaptureFailureExit`, so set it to restart or alert.
const captureWatcher = watch({
  session: 'my-agent',
  cli: 'claude',
  mode: 'capture',
  captureFailureExitCount: 60,   // optional
  captureFailureExitMs: 60_000,  // optional
  onCaptureFailureExit: () => console.error('tmux pane unreadable; watcher stopped'),
  onEvent(event) { console.log(event.type); },
});
```

### API reference

Every public export of `@hivecommons/pluk`, one entry each. `test/api-reference.test.js` parses the export names out of `src/index.ts` and fails when one goes missing from this subsection, so the reference cannot silently drift from the code.

Unless noted otherwise, every option object resolves the run dir the same way: an explicit `runDir` option, then `PLUK_RUN_DIR`, then the default (`$XDG_RUNTIME_DIR/pluk`, else `/tmp/pluk-<uid>`). Session names become path segments under the run dir, so they may contain only letters, numbers, underscore and dash.

#### Events

| Export | Signature | Purpose |
|--------|-----------|---------|
| `parseEvent` | `(line: string) => PlukEvent \| null` | Parse one JSONL log line into a `PlukEvent`, validating the envelope shape. Returns `null` for malformed JSON, non-objects, arrays, or objects missing a string `type`/`ts` and a `data` record of strings — anything a consumer that dereferences `event.data[...]` could not safely read. Use this to read pluk's JSONL logs instead of a blind `JSON.parse` cast. |
| `createEvent` | `(session: string, pane: string, source: string, seq: number, type: PlukEventType, data: Record<string, string>) => PlukEvent` | Build a versioned `v: 1` event envelope in the [Event Schema](#event-schema) shape (timestamp and pid filled in). |
| `EVENT_VERSION` | constant (`number`) | The envelope schema version `createEvent` stamps into `v` (currently `1`). Subscribers skip lines whose `v` is greater than this value; see [Schema version bumps](#schema-version-bumps) for the bump process. |
| `PlukEvent` | type | The envelope interface: `v`, `ts`, `seq`, `pid`, `session`, `pane`, `source`, `type`, `data`. |
| `PlukEventType` | type | Union of the event types listed under [Event Types](#event-types). |

#### Classification

| Export | Signature | Purpose |
|--------|-----------|---------|
| `Classifier` | class | `new Classifier(opts: ClassifierOptions)`. `classify(line)` returns a `PlukEvent` or `null`; `classifyFrame(frame)` classifies a whole rendered screen at once (capture mode, order-immune, covers TUIs); `rawOutput(line)` wraps a line as a `raw_output` event; `flush()` resolves a `state_change` verdict still deferred by the debounce; the `state` getter exposes the current debounced state (`'unknown'`, `'idle'` or `'working'`). State changes are debounced by 2 seconds so a render burst resolves to its last verdict. |
| `ClassifierOptions` | type | Options for `Classifier`: see the table below. |
| `stripANSI` | `(line: string) => string` | Remove ANSI escape sequences (ECMA-48/xterm CSI, OSC, DCS and C1 forms) and residual control bytes, and trim. This is what `watch` feeds the classifier in stream mode. |
| `ANSI_RED`, `ANSI_GREEN`, `ANSI_CYAN`, `ANSI_DIM`, `ANSI_BOLD`, `ANSI_RESET` | constants | Shared ANSI escape code strings for terminal output. |

`ClassifierOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `session` | string | — (required) | Session name stamped on every event |
| `pane` | string | `'0'` | tmux pane stamped on every event |
| `source` | string | `'pipe-pane'` | Emitting component stamped on every event |
| `patterns` | `PatternSet` | — (required) | Compiled detectors, from `getPatterns` or `loadPatterns` |
| `clock` | `() => number` | `Date.now()/1000` | Injectable epoch-seconds clock |
| `onPattern` | `(id: PatternId \| null) => void` | — | Detector observations before event filtering and debounce; `null` means no pattern matched a nonblank line |

#### Pattern loading

| Export | Signature | Purpose |
|--------|-----------|---------|
| `getPatterns` | `(cli: string, patternsDir?: string, warn?: PatternWarning) => PatternSet` | Resolve the pattern set for a CLI: an explicit `patternsDir` first, then the bundled `patterns/` directory, then the inline `BUILTIN_PATTERNS` fallback. `warn` receives fallback notices and invalid-regex warnings. |
| `loadPatterns` | `(patternsDir: string, cli: string, warn?: PatternWarning) => PatternSet` | Read and compile `<patternsDir>/<cli>.patterns` directly; throws when the file is missing or unreadable. |
| `parsePatternsContent` | `(content: string, cli: string, warn?: PatternWarning) => PatternSet` | Parse pattern-file content in the [Pattern File Format](#pattern-file-format) without touching the filesystem. |
| `listAvailableCLIs` | `(patternsDir: string) => string[]` | CLI names that have a `.patterns` file in a directory. |
| `bundledPatternsDir` | `() => string` | Path of the bundled `patterns/` directory shipped with the package. |
| `BUILTIN_PATTERNS` | `Record<string, string>` | Inline pattern-file content per CLI — the last-resort fallback used only when neither an explicit dir nor the bundled directory can be read. |
| `PatternSet` | type | One compiled `RegExp` or `null` per detector: `cli`, `idle`, `working`, `rateLimit`, `login`, `trustDialog`, `bypass`, `toolStart`, `toolEnd`, `error`, `model`, `sessionEnd`. A `null` detector never matches. |
| `PatternId` | type | A detector key: `IDLE_PATTERN`, `WORKING_PATTERNS`, `RATE_LIMIT_PATTERN`, `LOGIN_PATTERN`, `TRUST_DIALOG_PATTERN`, `BYPASS_PATTERN`, `TOOL_START_PATTERN`, `TOOL_END_PATTERN`, `ERROR_PATTERN`, `MODEL_PATTERN`, `SESSION_END_PATTERN`. |
| `PatternWarning` | type | `(msg: string) => void` — the warning callback the loading functions accept. |
| `hasAnyPattern` | `(p: PatternSet) => boolean` | True when at least one detector of the set compiled. `false` means nothing usable was parsed, for example from an empty pattern file. |

#### Subscribing

| Export | Signature | Purpose |
|--------|-----------|---------|
| `subscribe` | `(session: string, callback: (event: PlukEvent) => void, opts?: Omit<SubscriberOptions, 'session'>) => Subscriber` | Factory: constructs a `Subscriber`, registers the callback on its `event` event and starts the tail. |
| `Subscriber` | class | `EventEmitter` tailing `logs/<session>.jsonl` with `tail -f` behavior, surviving the watcher's in-place log rotation. `new Subscriber(opts: SubscriberOptions)`; `start(): Promise<void>`; `stop()`; `stats(): SubscriberStats`; `reportError(err)` emits `error` only when someone listens (an unlistened `error` event would throw); the `logFile` getter exposes the tailed path. Events: `event` (`PlukEvent`), `error`. |
| `SubscriberOptions` | type | Options for `Subscriber`/`subscribe`: see the table below. |
| `SubscriberStats` | type | Counters snapshot: `linesRead`, `malformedLines`, `unknownVersionLines`, `eventsFiltered`, `eventsEmitted`, `logRotations`, `rotationGaps`, `bytesBehindTail` (delivery lag in bytes: 0 when caught up, `null` before the tail has started or when the log cannot be stat'd). |

`SubscriberOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `session` | string | — (required) | Session whose log is tailed |
| `runDir` | string | run-dir resolution | Root holding `logs/` and `stats/` |
| `filter` | `PlukEventType[]` | — | Emit only these event types; others count in `eventsFiltered` |
| `fromBeginning` | boolean | `false` | Read the existing log from byte 0 instead of only new lines (a log that did not exist at start is always read from the beginning) |
| `verbose` | boolean | `false` | Progress lines on stderr |
| `fileWaitTimeoutMs` | number | `60000` | How long `start()` waits for the log file to appear before erroring |
| `stallAfterMs` | number | — | Off by default. When set: report an error when no bytes arrive for this long and the publisher's stats snapshot is stale, its pid is gone or its health counters keep rising; when the session's tmux pane has no pipe-pane open while tmux is alive (a stream-mode watcher is healthy but inputless; a capture watcher, `framesPolled` above 0, is exempt; a session with a live [control socket](#sessions-without-tmux) is judged on the `piped` field of its host's `info` reply instead of tmux, and a host that does not answer proves nothing); when lines keep arriving but none are well-formed pluk events; when input flows while no pattern matches (CLI output-format drift); when every arriving line is from a newer schema version (`unknownVersionLines` rising with no well-formed event this pluk can read in between — the subscriber is older than the watcher writing the log, so all of the session's events are skipped while the log stays fresh and never silent; readable events arriving between the skips restart the window, so a bump's overlap window never trips it); or when the publisher's snapshot shows a degraded pattern set that has persisted for the stall window (`detectorsDisabled` above 0, or a `patternsSource` fallback while the snapshot's `patternsRequested` says a `--patterns-dir` was passed — judged on the subscriber's own snapshot tick rather than only after silence, because a busy session with a disabled detector never goes quiet while events of the affected type are never emitted) |
| `exitOnRotationGap` | boolean | `false` | Report an error and stop the tail when a log rotation got ahead of the subscriber: its last delivered line is no longer in the kept tail, so lines in between were never delivered |
| `exitOnLagBytes` | number | — | Off by default. Report an error and stop the tail when `bytesBehindTail` stays above this many bytes for `exitOnLagSustainMs`. A reading at or below the threshold or a `null` reading resets the timer. Set to `0` to catch any sustained lag |
| `exitOnLagSustainMs` | number | `30000` (`LAG_SUSTAIN_MS`) | How long in milliseconds `bytesBehindTail` must stay above `exitOnLagBytes` before the subscriber reports an error and stops |

#### Watching

| Export | Signature | Purpose |
|--------|-----------|---------|
| `watch` | `(opts: WatchOptions) => WatchHandle` | Classify stdin line-by-line (`mode: 'stream'`, the default) or poll `tmux capture-pane` and classify each rendered frame (`mode: 'capture'`). See the examples above. |
| `WatchHandle` | type | What `watch` returns: `stop()`, `stats(): WatchStats`, `classificationStats(): ClassificationStats`. |
| `WatchOptions` | type | Options for `watch`: see the table below. |
| `WatchStats` | type | Counters snapshot: see the table below. |
| `ClassificationStats` | type | `patternMatches: Record<PatternId, number>` (detector matches, before filtering and debounce) and `classifierMisses: number` (nonblank input matching no detector). |
| `emptyWatchStats` | `() => WatchStats` | A zeroed `WatchStats`, the baseline `stats()` starts from. |
| `CAPTURE_FAILURE_EXIT_COUNT` | constant (`60`) | Capture mode: consecutive failed polls after which the watcher stops polling. |
| `CAPTURE_FAILURE_EXIT_MS` | constant (`60000`) | Capture mode: continuous failure duration in milliseconds after which the watcher stops polling. |

`WatchOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `session` | string | — (required) | Session name stamped on every event |
| `cli` | string | `'claude'` | Which CLI's pattern set to classify with |
| `patternsDir` | string | — | Custom patterns directory (falls back per `getPatterns`) |
| `onWarn` | `PatternWarning` | — | Same warnings as `getPatterns`'s callback |
| `input` | `Readable` | `process.stdin` | Stream mode: the input to classify |
| `filter` | `PlukEventType[]` | — | Emit only these event types |
| `includeRaw` | boolean | `false` | Also emit a `raw_output` event per line (stream) or per changed ANSI-stripped frame (capture) |
| `mode` | `'stream' \| 'capture'` | `'stream'` | `capture` polls the session's rendered screen on an interval and classifies whole frames |
| `pane` | string | session name | Capture mode: tmux pane target (tmux sessions only; a session behind a control socket has no pane) |
| `runDir` | string | run-dir resolution | Capture mode: root holding the session's `sessions/<session>.sock` control socket |
| `captureIntervalMs` | number | `1000` | Capture mode: poll interval in milliseconds |
| `captureFailureExitCount` | number | `CAPTURE_FAILURE_EXIT_COUNT` | Capture mode: consecutive failed polls that end the watcher |
| `captureFailureExitMs` | number | `CAPTURE_FAILURE_EXIT_MS` | Capture mode: continuous failure duration in milliseconds that ends the watcher |
| `onCaptureFailureExit` | `() => void` | — | Capture mode: called once when the watcher gives up after the exit bound above; the watcher then stops silently unless you set this |
| `outputErrors` | `{ count: number }` | fresh box | Shared counter the CLI's process-level survival guards increment when they swallow a fault; `stats()` reports its live value as `outputErrors` |
| `onEvent` | `(event: PlukEvent) => void` | — (required) | Event sink; a throw is counted in `emitErrors`, never crashes the watcher |

`WatchStats` fields: `linesSeen` (stream: lines received before ANSI stripping), `framesPolled` and `captureFailures` (capture: polls attempted and polls that threw), `classifyErrors` (classifications that threw and were dropped), `inputErrors` (stream: input stream errors swallowed), `eventsEmitted` (events handed to `onEvent` after filtering), `emitErrors` (`onEvent` callbacks that threw), `outputErrors` (process-level faults the survival guards swallowed), `eventsFiltered` (events dropped by the filter set).

#### Sessions

| Export | Signature | Purpose |
|--------|-----------|---------|
| `discoverSessions` | `(runDir?: string, opts?: DiscoverSessionsOptions) => SessionInfo[]` | List the sessions that have logs under a run dir, plus capture-mode sessions known only from their `stats/watch-<session>.json` snapshot. |
| `discoverSessionsWithStatus` | `(runDir?: string, opts?: DiscoverSessionsOptions) => SessionDiscovery` | The same list plus the status of the reads behind it, so "nothing is monitored" can be told from "the run dir cannot be read". |
| `SessionInfo` | type | One row: `session`, `cli`, `state`, `lastActivity`, `lastActivityAgo`, `eventCount` (event lines retained in the rotated log, not a lifetime total: it is bounded by `PLUK_LOG_KEEP_LINES` and drops at each rotation), `logFile`, `tmuxAlive`, `panePiped` (a pipe-pane is open), `monitoring` (`'ok'`, `'capture'`, `'no-pipe'`, `'stale'`, `'dead'`), `backend` (`'tmux'`, the backend a live control socket reports such as `'libghostty'`, or `'unknown'`; absent when the session is not alive), `rationguardWatchers` (count of this user's rationguard watchers for the session, or `null` when pgrep could not answer). |
| `SessionDiscovery` | type | `sessions: SessionInfo[]`, `logsDir`, and optional `logsDirError` (the logs dir exists but could not be read) and `tmuxError` (`tmux list-sessions` failed, so every tmux-hosted session reads as not tmux-alive; sessions behind a live control socket are unaffected, and the key is absent when no tmux read was needed), and `controlError` (a control-socket host did not answer, so its session can read as not alive while running). |
| `DiscoverSessionsOptions` | type | `activeOnly?: boolean` — list only sessions still alive on their host (a tmux server or a control socket). |

#### Retention

| Export | Signature | Purpose |
|--------|-----------|---------|
| `pruneEndedSessionLogs` | `(opts: PruneOptions) => PruneResult` | The library counterpart of `pluk clean`: removes `logs/<session>.jsonl` and the per-session `stats/watch-<session>.json` / `stats/subscribe-<session>.json` snapshots of ended sessions whose mtime is past the retention window, and `sessions/<session>.sock` control sockets past that window that refuse connections (left by a killed host). A live session's files are never touched, however old — liveness asks tmux and the run dir's control sockets. Throws, removing nothing, when `tmux list-sessions` times out (unless `aliveSessions` is passed). |
| `logRetentionDays` | `() => number \| undefined` | The `PLUK_LOG_RETENTION_DAYS` default retention age: a positive integer, or `undefined` when unset or invalid (retention off). |
| `PruneOptions` | type | Options for `pruneEndedSessionLogs`: see the table below. |
| `PruneResult` | type | `runDir`, `olderThanDays`, `dryRun`, `pruned: string[]` (files removed — on a dry run, the ones a real run would remove), `kept: number`, `failures: PruneFailure[]`. |
| `PruneFailure` | type | A file retention could not remove, or a directory it could not list: `file` and, when reported, the errno `code`. |

`PruneOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `olderThanDays` | number | — (required) | Remove an ended session's file when its mtime is at least this many days old |
| `runDir` | string | run-dir resolution | Root holding `logs/` and `stats/` |
| `dryRun` | boolean | `false` | Report what a real run would remove, without removing anything |
| `aliveSessions` | `ReadonlySet<string>` | live tmux `list-sessions` plus not-ended control sockets | Sessions considered alive |
| `beforeUnlink` | `(file: string) => void` | — | Test seam: runs immediately before each removal |

#### attach and send

| Export | Signature | Purpose |
|--------|-----------|---------|
| `attach` | `(opts: AttachOptions) => void` | One-command setup: session on tmux (default) or a control-socket backend + CLI + pluk pipe-pane + an optional companion (the rationguard watcher, or any command via `companion`). See the example above. |
| `AttachOptions` | type | Options for `attach`: see the table below. |
| `CompanionSpec` | type | A companion command `attach` spawns and reaps per session: `{ bin?: string; head: string[]; args?: string[] }` — `bin` the command as shell words (required to spawn), `head` the leading argv between it and the session name (rationguard's is `['watch']`), `args` extra flags appended after pluk's own `--run-dir=`. The spawn argv and the stale-instance reap are derived from the spec (#845); the `pluk sessions` watcher count is not — it covers only the rationguard sugar, so a session attached with a different companion reports `0` there (`SessionInfo.rationguardWatchers`). |
| `send` | `(opts: SendOptions) => void` | Inject text into a running session, on tmux or behind a control socket (what `pluk send` and rationguard rebuttals use). |
| `splitShellWords` | `(input: string) => string[]` | Split a command string into words exactly as `attach` splits `rationguardBin` and a companion's `bin`: POSIX quoting and backslash escapes, no expansion. Throws on an unterminated quote. |
| `resolveRationguardBin` | `(override?: string) => string` | The rationguard command `attach` would spawn: `override`, then `PLUK_RATIONGUARD_BIN`, then `rationguard` on `PATH`. Throws when it is not found. The two further parameters are test seams. |
| `escapeRegex` | `(text: string) => string` | Escape literal text for a `pgrep -f` pattern, with the same characters pluk's own watcher patterns escape. |
| `hasControlSocket` | `(session: string, runDir?: string) => boolean` | True when the run dir holds a control socket for the session that this user owns, so the session does not live on tmux. |
| `SendOptions` | type | Options for `send`: see the table below. |

`AttachOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `session` | string | — (required) | Session name to create |
| `cli` | string | `'claude'` | Which CLI to launch (one of the [Supported CLIs](#supported-clis)) |
| `cliCommand` | string | the CLI's launch command | Override the command entirely |
| `cliArgs` | string | — | Extra arguments appended to the launch command |
| `runDir` | string | run-dir resolution | Root holding `logs/` and `stats/` |
| `rationguard` | boolean | `false` | Start a rationguard watcher for the session (reaps this user's stale watchers for it first; without tmux, only those of the same run dir) |
| `companion` | `CompanionSpec` | — | Spawn a generic companion command per session — the mechanism `--rationguard` is the sugar for (#845): pluk spawns `<bin words> <head> <session> --run-dir=<runDir> <args...>`, reaps this user's stale instances of the spec's command for the session first, and stays in the terminal with it. Mutually exclusive with `rationguard`, `rationguardBin`, `rationguardArgs` and `rebuttal` |
| `rationguardBin` | string | PATH lookup | Explicit rationguard command (shell words); overrides PATH lookup |
| `rationguardArgs` | string[] | — | Extra arguments appended to the spawned rationguard watcher, after `watch`, the session and pluk's own flags; forwarding watcher flags through `rationguardBin` instead hides the watcher from the stale-watcher reap |
| `rebuttal` | `'log' \| 'send'` | — | Rationguard rebuttal mode: `send` injects text into the session, `log` only records |
| `dangerouslySkipPermissions` | boolean | `false` | Launch the CLI with its permission-skip flag (see `--dangerous`). Only bypass prompts in an environment you have deliberately isolated and authorized |
| `noRaw` | boolean | `false` | Do not include raw output events |
| `workDir` | string | current directory | Working directory the session starts in |
| `noOpen` | boolean | `false` | Do not open a terminal window for the session |
| `requireCapture` | boolean | `false` | Exit the calling process with status 1 if capture verification fails after wiring the pipe-pane or if no pluk binary was found to wire it. By default `attach` warns and continues. The session keeps running either way |
| `backend` | string | `'tmux'` (or `PLUK_SESSION_BACKEND`) | What hosts a new session: `'tmux'` or `'libghostty'` (see [Sessions without tmux](#sessions-without-tmux)); an existing session keeps its host |
| `verbose` | boolean | `false` | Progress lines on stderr |

`SendOptions` fields:

| Field | Type | Default | Purpose |
|-------|------|---------|---------|
| `session` | string | — (required) | Session to send to (a live control socket wins over a tmux session of the same name) |
| `text` | string | — (required) | Text to send; when neither `literal` nor `enter` is set, tmux key-name lookup applies (so `'C-c'` sends the key) |
| `enter` | boolean | `false` | Press Enter after the text (a separate keypress, always interpreted as the key) |
| `literal` | boolean | `false` | Send the text literally (`-l`) |
| `runDir` | string | run-dir resolution | Root holding the session's control socket and the `stats/send.json` snapshot |

#### Diagnostics

| Export | Signature | Purpose |
|--------|-----------|---------|
| `startDiagnostics` | `(command: 'watch' \| 'subscribe' \| 'classify', snapshot: () => Record<string, unknown>, flag: string \| undefined, write?: (line: string) => void) => () => void` | Opt-in, local-only health diagnostics (the library side of [`--diagnostics`](#health-diagnostics-watch-subscribe)): writes one JSON line per period to `write` (stderr by default) with the bounded counters your `snapshot` callback returns (a counter value may itself be a record over a fixed key set, as watch's `patternMatches` is). `command` labels each line: `'classify'` is the session-less classify pipe, the label its `stats/classify.json` snapshot also carries. `flag` is the raw `--diagnostics` value — unset disables, `'true'` means the 60 s default, a number sets the period in seconds (invalid values fall back to the default). Returns a function that writes a final summary and stops the timer. |

## Event Types

| Type | Meaning |
|------|---------|
| `raw_output` | Every non-empty terminal line (in `--capture` mode, each changed ANSI-stripped screen) |
| `state_change` | Agent went idle or started working |
| `rate_limit` | Usage limit / quota exhausted |
| `login_required` | Authentication needed |
| `trust_dialog` | Folder trust prompt |
| `bypass_permissions` | Permission bypass prompt |
| `tool_call_started` | Agent invoked a tool |
| `tool_call_completed` | Tool finished |
| `error` | Error in output |
| `model_changed` | Model was switched |
| `session_ended` | CLI session ended |
| `command_received` | Reserved; not currently emitted by `pluk send` / `pluk-send` |

## Event Schema

The JSONL event stream is pluk's stable telemetry surface. `pluk watch` and `pluk subscribe` write one JSON object per line to **stdout**; diagnostic and human-readable output (`pluk attach` progress and warnings, errors, `--diagnostics`) goes to **stderr**.

| Field | Type | Meaning |
|-------|------|---------|
| `v` | number | Schema version (currently `1`); changes only on a breaking envelope change |
| `ts` | string | UTC ISO-8601 timestamp with millisecond precision |
| `seq` | number | Per-process sequence number |
| `pid` | number | Process ID of the emitter |
| `session` | string | Session name |
| `pane` | string | tmux pane the event came from |
| `source` | string | Emitting component |
| `type` | string | One of the event types below |
| `data` | object | String-to-string map with event-specific details |

```json
{"v":1,"ts":"2026-01-01T00:00:00.000Z","seq":1,"pid":4242,"session":"my-agent","pane":"my-agent","source":"pluk","type":"state_change","data":{"from":"working","to":"idle","cli":"claude"}}
```

Existing fields and event types are not renamed or removed within a schema version; new event types and new `data` keys may be added, so consumers should ignore what they do not recognise. Counting events per `type` yields metrics such as classifier hits.

### Per-event-type `data` keys

Every `data` value is a string (an empty string when the classifier could not extract a value, e.g. `resets_at` with no recognizable reset time, `duration_ms` with no duration on the line, or `from` on `model_changed`). The keys each event type carries are:

| Type | `data` keys |
|------|-------------|
| `raw_output` | `line` |
| `state_change` | `from`, `to`, `cli` |
| `rate_limit` | `cli`, `message`, `resets_at` |
| `login_required` | `cli`, `prompt` |
| `trust_dialog` | `prompt`, `auto_approved` |
| `bypass_permissions` | `prompt`, `auto_approved` |
| `tool_call_started` | `tool`, `input_preview` |
| `tool_call_completed` | `tool`, `duration_ms` |
| `error` | `message`, `severity` |
| `model_changed` | `from`, `to` |
| `session_ended` | `cli` |
| `command_received` | `text`, `sender` |

`cli` names the CLI whose pattern set classified the line (present whenever a pattern set is loaded, which is always for bundled and `--patterns-dir` sets). `auto_approved` is `'false'` until an approval is auto-granted. `tool_call_started.input_preview` is the ANSI-stripped line truncated to 120 graphemes. The other fields that carry the line (`rate_limit.message`, `error.message`, `login_required.prompt`, `trust_dialog.prompt`, `bypass_permissions.prompt`, `model_changed.to`) are truncated to 1000 graphemes; `raw_output.line` is truncated the same way (the unstripped line in stream mode, the ANSI-stripped frame in `--capture` mode), and every truncated field is additionally capped at 8000 UTF-16 code units so one pathological grapheme cluster cannot defeat the bound. `command_received` is reserved for `pluk send` telemetry and not currently emitted, so no live event carries its keys.

`test/event-schema-docs.test.js` pins this table against the payloads `src/classifier.ts` actually emits, so a new event type or `data` key cannot ship without its payload being documented.

### Schema version bumps

The rules above keep version 1 additive forever. When a change cannot be made additively — a field is renamed, removed or re-typed, an event type is removed, or a `data` value stops being a string — the envelope version `v` increments, and the bump follows this process so consumers such as rationguard can depend on the envelope safely:

1. **Criteria.** `v` increments only for a change that breaks the additive rules above. Anything that can ship additively — a new event type, a new `data` key, a new envelope field older readers can ignore — must ship within the current version. A release that needs `v: 2` answers "why is this not additive?" in its changelog fragment.
2. **Notification.** The bump is announced before it takes effect: a `changed-` changelog fragment and a semver-major npm release (never a minor), plus a new `schema` event type — added under the additive rules — that the last `v: 1` release emits once at startup, whose `data` carries `from`, `to` and `effective` keys naming the release that will emit the new version, so running consumers see the transition on their own stream. This section is then updated with the new version's rules.
3. **Overlap window.** The first release emitting the new version ships at least 30 days after the `schema`-announcing `v: 1` release, so operators running the previous version see the announcement. After it ships, `v: 1` lines keep flowing and stay readable: a newer `pluk subscribe` never refuses an older version, and logs written before the bump remain valid input.
4. **Readers on unknown versions.** `pluk subscribe` (and the library `Subscriber`) skips a line whose `v` is a number greater than the version it understands — read before any envelope check, so a line whose bump renamed or re-typed `type`, `ts` or a `data` value is still counted as a newer version, not as a malformed line — warns once on stderr, and counts the skipped lines in `unknownVersionLines` (shown by `--diagnostics` and the `stats/subscribe-<session>.json` snapshot). It does not exit by default: during the overlap window both versions flow in one log, so a newer `pluk watch` sharing the run dir must not stop delivery of the `v: 1` lines around it. A subscriber run with `--stall-after=<secs>` does exit 1 once newer-version lines keep arriving for a whole stall window with no well-formed event this pluk can read in between: a log the subscriber can deliver nothing from while every other health signal stays green. Readable `v: 1` lines arriving between the skips restart the window, so the overlap window's mixed log never trips it. A missing or non-numeric `v` is not a newer version and is judged by the envelope validation alone.

## Send Command

Inject text into a running session — used by rationguard to send rebuttals, or by you to send commands:

```bash
# Send text and press Enter
pluk send my-agent --text="check the build logs" --enter

# The session can also be passed as a flag instead of a positional
pluk send --session=my-agent --text="check the build logs" --enter

# Send literal text (no key interpretation)
pluk send my-agent --text="hello world" --literal

# Also available as a standalone binary
pluk-send --session=my-agent --text="test" --enter
```

## Standalone Binaries

In addition to the `pluk <command>` subcommand form, three standalone binaries are installed alongside `pluk` and behave the same as their subcommand equivalents:

| Binary | Equivalent to |
|--------|---------------|
| `pluk-subscribe` | `pluk subscribe` |
| `pluk-classify` | `pluk watch` |
| `pluk-send` | `pluk send` |

Two subcommand aliases dispatch to the same code as their canonical spellings: `pluk ls` is an alias of `pluk sessions`, and `pluk classify` is an alias of `pluk watch` (the `pluk-classify` bin — the form `@hivecommons/rationguard` shells out to — dispatches to that same `classify` command).

## Supported CLIs

Built-in event-classification pattern files exist for: **Claude Code**, **GitHub Copilot CLI**, **Gemini CLI**, **Goose CLI**, **OpenAI Codex CLI**, **Aider**, **Oh My Pi (`omp`)**, **IBM Bob Shell (`bob`)**.

Custom patterns can be loaded from a directory with `--patterns-dir` or `getPatterns(cli, patternsDir, warn?)`
(the `watch()` equivalent is `patternsDir` plus `onWarn`). The optional `warn`/`onWarn` callback (`PatternWarning`)
receives a message when `<cli>.patterns` is missing from the directory and pluk falls back to the bundled set, or when
a custom regex fails to compile; without it the library stays silent as before.

### Pattern File Format

A pattern file is named `<cli>.patterns` (e.g. `codex.patterns`) and placed in
the directory passed to `--patterns-dir`. Each non-blank, non-comment line is
`KEY='regex'` — single or double quotes are both accepted, `#` starts a
comment, and blank lines are ignored. Every value is compiled as a JavaScript
`RegExp` source string, so use `|` for alternation (as in the bundled files
below). A key that is omitted, empty, or fails to compile is simply disabled
(treated as `null`) rather than raising an error; the `pluk` CLI reports an invalid regex on stderr (library callers
receive it through the warning callback) and its detector is disabled.

Recognized keys:

| Key | Meaning |
|-----|---------|
| `IDLE_PATTERN` | Terminal is at rest / showing a prompt |
| `WORKING_PATTERNS` | Agent is actively working (spinner, status hint) |
| `RATE_LIMIT_PATTERN` | Usage limit / quota exhausted |
| `LOGIN_PATTERN` | Authentication required |
| `TRUST_DIALOG_PATTERN` | Folder trust prompt |
| `BYPASS_PATTERN` | Permission-bypass prompt |
| `TOOL_START_PATTERN` | A tool call started |
| `TOOL_END_PATTERN` | A tool call completed |
| `ERROR_PATTERN` | Error in output |
| `MODEL_PATTERN` | Model was switched |
| `SESSION_END_PATTERN` | CLI session ended |

Minimal example (`codex.patterns`):

```
# codex.patterns — minimal custom pattern file
IDLE_PATTERN='^\$ $'
WORKING_PATTERNS='Thinking|Generating'
ERROR_PATTERN='^\s*Error:|^\s*FATAL'
```

See `patterns/*.patterns` in this repo for complete, real-world examples.

## Consumer Integration

pluk supports two integration modes and commits to both:

1. **Shelled-out CLI.** The consumer installs pluk (globally, or pinned on
   `PATH`) and invokes `pluk attach` / `pluk watch` / `pluk send` /
   `pluk subscribe` as external processes, reading the JSONL logs they
   produce. This is how [Hive](https://github.com/hivecommons/hive) and
   [Crux](https://github.com/hivecommons/crux) use pluk.
2. **Bundled dependency.** The consumer declares `@hivecommons/pluk` in its
   npm `dependencies` and uses the `pluk` binary and library that ship with
   it — install-and-go, with no separate pluk install for the end user. This
   is how
   [@hivecommons/rationguard](https://www.npmjs.com/package/@hivecommons/rationguard)
   delivers rebuttals.

The compatibility surface is the same in both modes: the versioned JSONL
event envelope ([Event Schema](#event-schema)) and the user-facing semantics
of `attach`, `watch`, `send` and `subscribe`.

Bundling has one consequence consumers must plan for: a released consumer
carries the pluk version it was published with. Behavioral fixes in pluk —
send timeouts, new terminal backends, stats snapshots — reach a bundling
consumer only after that consumer bumps its dependency and cuts its own
release.

**Minimum-support policy:**

- Patch releases (`0.x.y` → `0.x.y+1`) do not change send or attach behavior;
  a bundled consumer can take them without retesting delivery.
- Behavioral changes to send or attach semantics land in minor releases
  (`0.x` → `0.x+1`) and are called out in the changelog, so bundled consumers
  can review, bump and retest deliberately.
- When a release changes send or attach semantics, release preparation
  notifies the repositories that bundle pluk; see
  [CONTRIBUTING.md](CONTRIBUTING.md#releases) for the checklist step.

## Works With

- **[Hive](https://github.com/hivecommons/hive)** — its container image installs pluk, and every agent's tmux session is piped through `pluk watch --include-raw` into a per-session JSONL log under `/var/run/pluk/logs/`
- **[Crux](https://github.com/hivecommons/crux)** — the agent runtime split out of Hive; when `pluk` is on `PATH`, it attaches `pluk watch` to each agent tmux session it launches
- **[@hivecommons/rationguard](https://www.npmjs.com/package/@hivecommons/rationguard)** — real-time rationalization detection and rebuttal
- **[@hivecommons/promptargs](https://www.npmjs.com/package/@hivecommons/promptargs)** — template variable substitution for AI prompts

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers local setup, tests, and how to add or fix a CLI pattern set. If an agent CLI's output is misclassified, or you want pluk to support a new CLI, open a [pattern request](https://github.com/hivecommons/pluk/issues/new?template=pattern_request.yml). For questions, join the [Hive Commons Discord](https://hivecommons.dev/discord), or watch the hive live on [Twitch](https://www.twitch.tv/hivecommons). To talk to the maintainers live, join the biweekly [Hive Commons community meeting](https://docs.hivecommons.dev/docs/community/meetings).

## License

Apache-2.0
