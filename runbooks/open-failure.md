# Runbook: `pluk open` hangs or times out on a session without tmux

Use this when `pluk open <session>` exits 1 with
`session "<session>": session control timed out` or
`cannot attach: session control timed out`, or prints nothing and never
returns, for a session behind a control socket (`--backend=libghostty`, hosted
by `crux-session`). For a session on the tmux server, `pluk open` is
`tmux attach` — see [attach-failure.md](attach-failure.md) instead.

When `<run-dir>/sessions/<session>.sock` exists and is owned by this user,
`pluk open` talks to the host twice, and the message says which step the host
did not answer. Each step is bounded at about 4 s, but only step 1 follows
`PLUK_CONTROL_CALL_TIMEOUT_MS` (the README's environment table lists the
override); step 2's attach handshake has its own fixed 4 s bound, which no
environment setting changes, so shrinking the knob speeds up a wedged `info`
request only:

1. It asks the host for `info`, to learn whether the session is alive. A host
   that is running and accepting connections but answering nothing fails here,
   with `session "<session>": session control timed out`.
2. It sends the attach request and waits for the reply header. A host that
   answered `info` and then went silent fails here, with
   `cannot attach: session control timed out`. Releases without this bound
   hang at this step with no message.

The bounds do not limit the attached session: once the reply header arrives it
may sit idle indefinitely, and `C-b d` detaches as usual.

If the `info` request gets no usable session — the socket refuses connections,
or the host replies with an error or says the session exited — `pluk open`
runs `tmux attach` instead, and the message and exit status are tmux's (for
example `can't find session`).

Exit codes on the control-socket path: `0` means the terminal was connected and
the session later ended or was detached; `1` means either timeout above, or
that the attach client failed. The client prints `cannot attach: ...` for a
missing terminal, a malformed reply, a closed connection or the host's own
error reply; a socket that fails between the two steps prints Node's error
without that prefix (for example `connect ECONNREFUSED <path>`).

## Who is affected

Anyone re-attaching to a session without tmux — the reattach hint `pluk
attach` prints, and the mid-rollback re-attach step in
[release-rollback.md](release-rollback.md). Without a bound, an operator who
hit a silent host during an incident lost the shell with no signal.

## Triage

1. Confirm the session is behind a control socket, and whether its host
   answers `info`:
   ```sh
   pluk sessions --json [--run-dir=<path>]
   ```
   A row whose `backend` is present and not `tmux` is a control-socket
   session. A `controlError` key (`no answer in time from: <names>`) means
   that host did not answer the batch `info` request, and its sessions can
   show as not alive (○) while still running. No `controlError` does not clear
   the host: one that fails only at the attach step still answers `info`.
2. Check the socket and the host process:
   ```sh
   ls -l "<run-dir>/sessions/<session>.sock"
   pgrep -u "$(id -u)" -fa "crux-session.*--name=<session>( |$)"
   ```
   A socket with no matching host process is one left by a killed host — it
   refuses connections, so `pluk open` falls back to `tmux attach` and fails
   fast rather than timing out. A host process that is running while
   `pluk open` times out is not answering.
3. Give a slow host one retry. A host still starting up (just attached, or
   the machine heavily loaded) can miss a bound once; a host that keeps timing
   out `pluk open` across a minute is wedged, not slow.

## Recovery

1. End the wedged host: kill the `crux-session` process found in Triage step
   2 (the session's agent is a child of it and goes with it — anything in the
   session is lost, exactly as with `tmux kill-session`). Do not just remove
   the socket: pluk leaves a socket whose host may still be running in place,
   and only one that refuses connections is cleaned up automatically.
2. Start a fresh session and re-attach:
   ```sh
   pluk attach <session> --backend=libghostty [--run-dir=<path>]
   ```
   If the wedge recurs on the new host, capture what it was doing first
   (its process state, `ps -o stat,wchan -p <pid>`, and anything it logged),
   then treat it as a host regression: see [release-rollback.md](release-rollback.md)
   if a pluk release coincided with it, and file a postmortem using
   [postmortem-template.md](postmortem-template.md) once users were affected.
3. The session's monitoring does not depend on the attach: if `pluk sessions`
   showed the watcher healthy (`MONITORING: ok`), its events kept flowing
   throughout; check [session-monitoring-failure.md](session-monitoring-failure.md)
   only if they did not.
