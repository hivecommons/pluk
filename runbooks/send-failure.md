# Runbook: `pluk send` fails or text never reaches the agent

Use this when `pluk send` exits non-zero, or exits cleanly but the text does
not appear in the agent's pane, including rebuttals from
`pluk attach --rationguard --rebuttal=send`.

## Who is affected

Anyone injecting text into a monitored session. A failed send leaves the agent
without the rebuttal or command it was meant to receive; pluk does not retry.

## Objectives

Targets for the send path (injected commands and rebuttal delivery, including
`pluk attach --rationguard --rebuttal=send`), expressed in signals pluk already
emits. A breach means open this runbook.

| Objective | Signal | Target |
| --- | --- | --- |
| Delivery success | Exit code of each `pluk send` invocation | 0; exit 1 means the text was not delivered and pluk does not retry |
| Transport health | `tmuxSendFailures` in `<run-dir>/stats/send.json`, read at the time of a suspected failure | 0 |
| Transport health over time | `sendFailuresTotal` in `<run-dir>/stats/send.json` | Flat over any period |
| Totals continuity | `sendTotalsReset` in `<run-dir>/stats/send.json` | Absent; when present, the totals restarted from 0 because the previous snapshot existed but could not be read |
| Snapshot writability | `statsWriteFailures` in `<run-dir>/stats/send.json`, plus a `could not write stats/send.json` warning on the sending process's stderr | 0; above 0 (or a warning printed), the snapshot is stale — a stale `updated_at` means the write path failed, not that no sends occurred |
| Totals serialization | `lockGiveups` in `<run-dir>/stats/send.json`, plus a `could not acquire the stats lock` warning on the sending process's stderr | 0; above 0 (or a warning printed), at least one totals update ran without the stats lock, so the totals are a lower bound for that window — overlapping sends may have been dropped from them |

`<run-dir>` is the run dir the failing command itself selects: `pluk send`
resolves it from `--run-dir=<path>`, else `PLUK_RUN_DIR`, else the default
(`$XDG_RUNTIME_DIR/pluk`, else `<tmpdir>/pluk-<uid>`); attach's CLI-launch
keys land in attach's selected run dir. A `pluk send` invoked without
`--run-dir`/`PLUK_RUN_DIR` therefore publishes in the *default* run dir, not
the one attach printed — scrape the tree the failing command actually writes.

`tmuxSendFailures` is latest-invocation only: it is process-local, rewritten
after each `send-keys` call, and a later successful `pluk send` resets it to 0
(triage step 6). `sendFailuresTotal` (with `sendAttemptsTotal`) is cumulative
per run dir: each `send-keys` call adds to the totals read from the previous
snapshot, so a supervisor can alert on recurring failures over a period. The
read-modify-write is serialized by a short-lived lock in `stats/`, so
concurrent sends (a rationguard rebuttal racing a manual `pluk send`, or
attach typing its launch keys) each add to the totals and none is lost; a
holder that crashed mid-update can delay the next snapshot by at most a few
seconds before the lock is reclaimed. When acquisition gives up instead — an
unremovable stale lock, sustained contention, or a stats dir that cannot be
probed — the update runs without the lock and `lockGiveups` (latest-invocation,
like `statsWriteFailures`) plus the stderr warning say so: that update added to
the totals without mutual exclusion, so sends overlapping it may have been
dropped and the totals are a lower bound from that point on. A later process
can write the snapshot with `lockGiveups` 0 — the counter is
latest-invocation, so a fresh 0 does not undo the undercount; the stderr
warning is the durable record of the window — the same undercount
`sendTotalsReset` guards against reading as transport health. Deleting `stats/send.json` restarts the
totals; a snapshot that existed but could not be read or parsed restarts them
too, and marks that restart with `sendTotalsReset` so a flat `sendFailuresTotal`
across a reset is not mistaken for transport health.

`pid` is the process that wrote the snapshot — the last one-shot `pluk send`,
or the attach process typing its launch keys — and it exits when that send
completes. It is **not** a liveness signal for the send path: a dead `pid`
with a fresh `updated_at` is the normal state of a completed send, and a live
one may be a coincidental recycled pid. This is the opposite of the watch and
subscribe snapshots, where `pid` is the publisher liveness check (see
[session-monitoring-failure.md](session-monitoring-failure.md)); the send path
has no long-lived process to check, so judge it by the exit code and the
counters above, never by `pid`.

## Triage

1. Read the exit code and stderr.
   - Exit 1 with `session name is required` or `text is required`: fix the
     arguments (`pluk send <session> --text="..."`).
   - Exit 1 with `failed to send to session "<name>": ...`: the session's host
     rejected the send — tmux's own error for a tmux session, or the control
     socket's for a session [without
     tmux](../README.md#sessions-without-tmux).
2. Does the session exist under that exact name? pluk matches names exactly
   (`=<name>:`), so a prefix or a different case does not match.
   ```sh
   tmux has-session -t "=<session>:" && echo ok
   pluk sessions
   ```
   A row with state `no events` means no event has been parsed yet (dead
   capture or quiet session); exit 1 with a `cannot read logs dir` warning
   means the run dir is unreadable — see
   [run-dir-refused.md](run-dir-refused.md).
   For a session without tmux (`--backend=libghostty`), the send must use the
   run dir the session was started with, or pluk looks for it on tmux and
   reports `can't find session`. The socket must exist there and be yours:
   ```sh
   ls -l "<run-dir>/sessions/<session>.sock"
   ```
   `session control timed out` means its `crux-session` process is running but
   not answering.
3. Does the tmux server answer for the user running `pluk send`? A different
   user, or a different `TMUX_TMPDIR`, talks to a different server.
4. Text arrived but did not run: `pluk send` types the text only. Add
   `--enter` to press Enter afterwards.
5. Text arrived mangled: use `--literal` so tmux types it verbatim instead of
   looking up key names.
6. Check the send snapshot `<run-dir>/stats/send.json` (same run dir as the
   failing command): `tmuxSendFailures` > 0 with a fresh `updated_at` confirms
   tmux rejected the send-keys attempt rather than the agent ignoring the text.
   The run dir is the one the failing `pluk send` selected — `--run-dir=<path>`
   if given, else `PLUK_RUN_DIR`, else the default (`$XDG_RUNTIME_DIR/pluk`,
   else `<tmpdir>/pluk-<uid>`); attach's launch keys write attach's run dir.
   It is the latest process only, so a later successful `pluk send` resets it to 0;
   `sendFailuresTotal` does not reset (a `sendTotalsReset` marker in the snapshot
   means the totals restarted because the previous snapshot was unreadable).
   A stale `updated_at` does not always mean no sends occurred:
   `statsWriteFailures` above 0 in the snapshot, or a
   `could not write stats/send.json` warning on the sending process's stderr,
   means the snapshot write path failed — check the run dir is writable.

## Common causes

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `can't find session` / `no server running` | Session ended, wrong name, or wrong tmux server | Check step 2 and 3; re-run `pluk attach` if the session was recreated |
| `spawn tmux ENOENT` | tmux is not on `PATH` for the caller | Install tmux or fix `PATH` for the calling process |
| `pluk send` exits 1 after about 5 s with `ETIMEDOUT` | tmux server wedged (accepts the socket, never answers) | Time `tmux list-sessions` and restart the tmux server, see [session-monitoring-failure.md](session-monitoring-failure.md). The 5 s is the `PLUK_TMUX_QUERY_TIMEOUT_MS` default |
| Text typed but not submitted | `--enter` was not passed | Re-send with `--enter` |
| Key name typed as a key (for example `C-c`) | Bare form sends via tmux key lookup | Pass `--literal` to type the characters |
| Rebuttals never arrive | Attach was started without `--rebuttal=send`, or the rationguard watcher died | See [attach-failure.md](attach-failure.md) |

## Recovery

1. Fix the cause and re-run the same `pluk send` command.
2. Confirm: `tmux capture-pane -p -t "=<session>:"` shows the text in the pane.
3. If rebuttals are still not delivered, re-run `pluk attach <session>
   --rationguard --rebuttal=send`; re-attaching is safe.
4. If send worked on the previous release and fails on the current one, treat
   it as a regression: see [release-rollback.md](release-rollback.md) and
   file a postmortem using [postmortem-template.md](postmortem-template.md).
