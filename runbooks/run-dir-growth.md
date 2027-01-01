# Runbook: the pluk run dir grows without bound

Use this when the run directory keeps accumulating session logs (`logs/*.jsonl`
count only rises) or per-session stats snapshots (`stats/watch-<session>.json`,
`stats/subscribe-<session>.json` count only rises) or control sockets
(`sessions/<session>.sock` count only rises), `pluk sessions` lists
long-dead sessions or takes visibly longer on every run, or the filesystem
holding the run dir (tmpfs by default: `$XDG_RUNTIME_DIR/pluk`) fills up.
`PLUK_LOG_MAX_BYTES` bounds the size of one session's log; nothing else bounds
how many ended sessions' logs — or per-session stats snapshots — remain, so a
long-lived host that churns monitored sessions grows the run dir in session
count forever.

## Who is affected

Long-lived deployments that attach many short-lived sessions — the Hive
container shape, where every agent session is piped to a per-session JSONL log
under one run dir. The default run dir lives on tmpfs, so the growth is RAM:
when it fills, new session logging breaks, and the only after-the-fact signal
is a rising `logRotationFailures` (see
[session-monitoring-failure.md](session-monitoring-failure.md)).

## Objectives

| Objective | Signal | Target |
| --- | --- | --- |
| Bounded run dir | File count and bytes under `<run-dir>/logs/` and `<run-dir>/stats/`, and file count under `<run-dir>/sessions/` | Flat once `pluk clean` runs on a retention age |
| Cheap session listing | `pluk sessions --active` runtime | Does not read ended sessions' logs, so it stays fast however many stale logs remain |
| No live-session loss | Logs of sessions alive in tmux or behind a control socket | Never pruned, whatever their age |

## Triage

1. Confirm the growth is ended sessions' files, not one live session's log:
   ```sh
   ls "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/logs" | wc -l
   du -sh "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/logs"
   ls -A "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/stats" | wc -l
   ls -A "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/stats" | grep -c '^\.snapshot-'
   ls "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/sessions" | grep -c '\.sock$'
   ```
   `ls -A` counts dot entries too: the second line counts `stats/.snapshot-*`
   staging directories, which plain `ls` hides. A handful is normal (a
   publish in flight, or one a killed publisher left within the last minute);
   a count that keeps rising means no stats publish is running to reap them —
   see Common causes. A single huge file is a rotation problem
   ([session-monitoring-failure.md](session-monitoring-failure.md)); many
   stale files — session logs or per-session stats snapshots — is this
   runbook. The last line counts control sockets: one per live control-socket
   host, plus one per host killed uncleanly (SIGKILL, the OOM killer, power
   loss, a killed container) that never unlinked its socket. A count well
   above the number of live hosts is that leak — see Common causes.
2. Check which sessions are still alive before pruning anything:
   ```sh
   pluk sessions --active
   ```
   `--active` lists only sessions that still exist, in tmux or behind a control
   socket, without reading the stale logs.
3. Preview what retention would remove:
   ```sh
   pluk clean --older-than=<days> --dry-run
   ```
   A file is selected only when its session no longer exists, in tmux or behind a control socket, **and**
   the file's mtime is at least `<days>` days old. In `stats/` only the
   per-session snapshots (`watch-<session>.json`, `subscribe-<session>.json`)
   are candidates; the shared per-command snapshots are replaced in place and
   never removed. In `sessions/` a control socket is selected on its own
   evidence: it is a socket you own, its mtime is at least `<days>` days
   old, **and** it refuses connections — nothing listens on it any more. A
   socket that answers, or times out (a wedged host may still be running),
   is kept. With tmux itself down every session counts as ended; the
   mtime guard is what keeps such a run from touching anything recent. A
   wedged tmux server — running but not answering — is not that case:
   `pluk clean` cannot tell which sessions are alive, so it removes nothing
   and exits 1 (see Recovery step 1) instead of guessing.

## Recovery

1. Prune on an explicit age (start with a dry run):
   ```sh
   pluk clean --older-than=7            # or --older-than=<days> --json from a scheduler
   ```
   Exit 0 means every selected file was removed. Exit 1 means one of two
   things. Either some files could not be removed, or `logs/`, `stats/` or
   `sessions/` could not be listed (typically the scheduler runs as a different user from
   the sessions); each path is named on stderr and `--json` reports its errno
   code; inspect those paths, then re-run. Or
   `tmux list-sessions` timed out, so which sessions are still alive is
   unknown and nothing was removed: the message names no paths because the
   problem is the tmux server, not the files. That is a wedged server
   (accepting the socket but never answering): time `tmux list-sessions`
   yourself, and if it takes more than a few seconds restart the tmux server
   (see [session-monitoring-failure.md](session-monitoring-failure.md)), then
   re-run `pluk clean`. `--json` prints `{runDir, olderThanDays,
   dryRun, pruned, kept, failures}` for schedulers.
2. Make it standing: set `PLUK_LOG_RETENTION_DAYS` to a positive integer and
   schedule `pluk clean` (cron, systemd timer, or a container entrypoint
   loop), or pass `--older-than=<days>` directly:
   ```sh
   # cron: prune ended sessions' logs and stats snapshots older than 7 days, hourly
   0 * * * * PLUK_RUN_DIR=/var/run/pluk pluk clean --older-than=7
   ```
3. Confirm the run dir stops growing and `pluk sessions` is fast again.

## Common causes

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Log count rises, never falls | No retention configured | Schedule `pluk clean` with `--older-than` or `PLUK_LOG_RETENTION_DAYS` |
| `pluk sessions` slow, buries live sessions | Every invocation reads every stale log in full | Use `pluk sessions --active`; prune with `pluk clean` |
| New session logging breaks; `logRotationFailures` rises | Run dir filesystem full (tmpfs default) | Free space with `pluk clean`, then see [session-monitoring-failure.md](session-monitoring-failure.md) |
| `stats/` per-session files (`watch-<session>.json`, `subscribe-<session>.json`) rise, never fall | Ended sessions' snapshots are never removed otherwise | Schedule `pluk clean` with `--older-than` or `PLUK_LOG_RETENTION_DAYS`, exactly as for logs |
| `sessions/*.sock` count rises, never falls, well above the number of live hosts | Control-socket hosts killed uncleanly (SIGKILL, OOM killer, power loss, killed container) leave their socket behind; only `pluk attach` re-creating the same name removed it before (#883) | Schedule `pluk clean` with `--older-than` or `PLUK_LOG_RETENTION_DAYS`: it removes a socket past the age that refuses connections, and keeps any that answers or times out |
| `pluk clean` exits 1 naming `logs/`, `stats/` or `sessions/` itself | The directory cannot be listed (wrong user, permissions, or not a directory) | Run `pluk clean` as the user that owns the run dir |
| `stats/.snapshot-*` directories (visible only with `ls -A`) | A publisher killed mid-write (SIGKILL, OOM killer, power loss) skipped its own cleanup | Nothing to schedule: the next stats publish in the run dir (any `pluk watch`, `subscribe`, `send` or classify pipe) removes every staging directory older than a minute (#872). With no publisher running, `rm -rf "<run-dir>/stats/.snapshot-"*` is safe |
| Shared `stats/<command>.json` files | Not this runbook | Bounded by design: one snapshot file per command, atomically replaced |
| `pluk clean` exits 1 with `tmux list-sessions timed out`, nothing removed | tmux server wedged (accepts the socket, never answers) | Time `tmux list-sessions` and restart the tmux server, see [session-monitoring-failure.md](session-monitoring-failure.md); then re-run `pluk clean` |

## Notes

- `pluk clean` never removes the log or per-session stats snapshot of a
  session still alive, in tmux or behind a control socket, however old its mtime is, and never follows or
  unlinks a symlink planted over a swept file name (`lstat`, not `stat`).
- A tmux server that is wedged (it stops answering `list-sessions`) is not
  read as "no live sessions": `pluk clean` removes nothing and exits 1 with
  `could not determine live sessions: tmux list-sessions timed out, so live
  sessions are unknown; nothing was removed` on stderr, so a scheduler can
  tell a failed sweep from a completed one (#735). tmux merely being down or
  absent still prunes as before.
- The per-session stats snapshots (`stats/watch-<session>.json`,
  `stats/subscribe-<session>.json`, one per session-attributed watcher or
  subscriber) are swept under the same two guards as the logs; the shared
  `stats/<command>.json` snapshots are atomically replaced in place and are
  never removed.
- `pluk clean` removes a `sessions/<session>.sock` control socket only when
  it is a real socket (`lstat`, never followed) owned by the invoking user,
  its mtime is past the retention age, and it refuses connections. A socket
  that answers — even to report its session exited, since its host still owns
  the file — times out, belongs to another user or is newer is kept and
  counted in `kept`. A tmux session of the same name does not protect a dead
  socket: it says nothing about the socket's host.
- `pluk clean` does not select `stats/.snapshot-*` staging directories; they
  belong to no session. Each stats publish reaps the ones older than
  `STATS_STAGING_STALE_MS` (60 s) before staging its own, so a killed
  publisher's leftover lasts only until the next publish in that run dir.
- `PLUK_LOG_RETENTION_DAYS` is read by `pluk clean` in the shell that runs it;
  `pluk attach` does not forward it to the pipe-pane watcher.
- `pluk clean` with no age available (`--older-than` absent and
  `PLUK_LOG_RETENTION_DAYS` unset or not a positive integer) exits 2 rather
  than guess a retention age.
- The default run dir is volatile storage (tmpfs wiped on reboot, removed on
  full logout, or age-cleaned by systemd-tmpfiles under `/tmp`), so the
  retention model above — ended sessions' logs deliberately kept for days
  until `pluk clean` selects them — only holds on a run dir pointed at
  persistent storage via `PLUK_RUN_DIR`.
