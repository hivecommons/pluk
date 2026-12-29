# Runbook: `pluk open` hangs or times out on a session without tmux

Use this when `pluk open <session>` prints nothing and never returns, or exits
1 with `cannot attach: session control timed out`, for a session behind a
control socket (`--backend=libghostty`, hosted by `crux-session`). For a
session on the tmux server, `pluk open` is `tmux attach` — see
[attach-failure.md](attach-failure.md) instead.

`pluk open` picks the control-socket path whenever
`<run-dir>/sessions/<session>.sock` exists and is owned by this user. That
socket existing proves only that a host created it, not that the host answers:
a wedged host — a `crux-session` process that is alive and still accepting
connections but never answering requests — used to leave `pluk open` hanging
forever with no message, because the attach handshake was the one
control-socket request with no timeout. The handshake (connect, send the
attach request, wait for the host's reply header) is now bounded like every
other control-socket request (`pluk send`, `pluk sessions`, `pluk watch
--capture` all fail within seconds on the same host): a host that stays
silent fails with `cannot attach: session control timed out` and exit 1. The
bound covers the handshake only — once the reply header arrives, the attached
session may sit idle indefinitely, and `C-b d` detaches as usual.

Exit codes: `0` means the terminal was connected and the session later ended
or was detached; `1` means the attach client failed — timeout, a refused or
unreachable socket, a malformed reply, or the host's own error reply (all
printed as `cannot attach: ...`) — or `pluk open` was run without a terminal
(`cannot attach: not a terminal`).

## Who is affected

Anyone re-attaching to a session without tmux — the reattach hint `pluk
attach` prints, and the mid-rollback re-attach step in
[release-rollback.md](release-rollback.md). An operator who hits the hang
during an incident loses the shell with no signal; the bounded failure names
the host instead.

## Triage

1. Confirm the session is behind a control socket, and whether its host
   answers anything at all:
   ```sh
   pluk sessions --json [--run-dir=<path>]
   ```
   A row whose `backend` is present and not `tmux` is a control-socket
   session. A `controlError` key (`no answer in time from: <names>`) means
   that host did not answer the batch `info` request either — the same wedged
   host — and its sessions can show as not alive (○) while still running.
2. Check the socket and the host process:
   ```sh
   ls -l "<run-dir>/sessions/<session>.sock"
   pgrep -u "$(id -u)" -fa "crux-session.*--name=<session>( |$)"
   ```
   A socket with no matching host process is one left by a killed host — it
   refuses connections, so `pluk open` fails fast rather than timing out.
   A host process that is running while `pluk open` times out is wedged: it
   accepts the connection but never answers.
3. Give a slow host one retry. A host still starting up (just attached, or
   the machine heavily loaded) can miss the handshake bound once; a host that
   stays silent across `pluk open` and the `pluk sessions --json` check above
   across a minute is wedged, not slow.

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
