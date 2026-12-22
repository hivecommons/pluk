# Runbook: the pluk run dir grows without bound

Use this when the run directory keeps accumulating session logs (`logs/*.jsonl`
count only rises), `pluk sessions` lists long-dead sessions or takes visibly
longer on every run, or the filesystem holding the run dir (tmpfs by default:
`$XDG_RUNTIME_DIR/pluk`) fills up. `PLUK_LOG_MAX_BYTES` bounds the size of one
session's log; nothing else bounds how many ended sessions' logs remain, so a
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
| Bounded run dir | File count and bytes under `<run-dir>/logs/` | Flat once `pluk clean` runs on a retention age |
| Cheap session listing | `pluk sessions --active` runtime | Does not read ended sessions' logs, so it stays fast however many stale logs remain |
| No live-session loss | Logs of sessions alive in tmux or behind a control socket | Never pruned, whatever their age |

## Triage

1. Confirm the growth is ended sessions' logs, not one live session's log:
   ```sh
   ls "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/logs" | wc -l
   du -sh "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}/logs"
   ```
   A single huge file is a rotation problem
   ([session-monitoring-failure.md](session-monitoring-failure.md)); many
   stale files is this runbook.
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
   A log is selected only when its session no longer exists, in tmux or
   behind a control socket, **and** the log's mtime is at least `<days>` days old. With tmux itself down every
   tmux session counts as ended; the mtime guard is what keeps such a run from
   touching anything recent.

## Recovery

1. Prune on an explicit age (start with a dry run):
   ```sh
   pluk clean --older-than=7            # or --older-than=<days> --json from a scheduler
   ```
   Exit 0 means every selected log was removed; exit 1 means some could not
   be removed (each is named on stderr; `--json` reports its errno code) —
   inspect those paths, then re-run. `--json` prints `{runDir, olderThanDays,
   dryRun, pruned, kept, failures}` for schedulers.
2. Make it standing: set `PLUK_LOG_RETENTION_DAYS` to a positive integer and
   schedule `pluk clean` (cron, systemd timer, or a container entrypoint
   loop), or pass `--older-than=<days>` directly:
   ```sh
   # cron: prune ended sessions' logs older than 7 days, hourly
   0 * * * * PLUK_RUN_DIR=/var/run/pluk pluk clean --older-than=7
   ```
3. Confirm the run dir stops growing and `pluk sessions` is fast again.

## Common causes

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Log count rises, never falls | No retention configured | Schedule `pluk clean` with `--older-than` or `PLUK_LOG_RETENTION_DAYS` |
| `pluk sessions` slow, buries live sessions | Every invocation reads every stale log in full | Use `pluk sessions --active`; prune with `pluk clean` |
| New session logging breaks; `logRotationFailures` rises | Run dir filesystem full (tmpfs default) | Free space with `pluk clean`, then see [session-monitoring-failure.md](session-monitoring-failure.md) |
| `stats/` files | Not this runbook | Bounded by design: one snapshot file per command, atomically replaced |

## Notes

- `pluk clean` never removes the log of a session still alive in tmux or
  behind a control socket, however old its mtime is, and never follows or unlinks a symlink planted over a log
  name (`lstat`, not `stat`).
- `PLUK_LOG_RETENTION_DAYS` is read by `pluk clean` in the shell that runs it;
  `pluk attach` does not forward it to the pipe-pane watcher.
- `pluk clean` with no age available (`--older-than` absent and
  `PLUK_LOG_RETENTION_DAYS` unset or not a positive integer) exits 2 rather
  than guess a retention age.
