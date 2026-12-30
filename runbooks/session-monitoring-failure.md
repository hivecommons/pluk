# Runbook: `pluk subscribe` / `pluk watch` goes quiet

Use this when `pluk subscribe` or `pluk watch` prints nothing for a session
that should be active, exits with an error, or reports the wrong state.

## Who is affected

Anyone consuming the JSONL event stream. A silent subscriber looks identical
to an idle agent, so rate limits, errors and stalls go unnoticed.

## Objectives

Targets for the pipeline (attach, watch, JSONL log, subscribe, and the rationguard
watcher that consumes it; the session-less classify pipe has its own section
below), expressed in
signals pluk already emits. A breach means open this runbook.

| Objective | Signal | Target |
| --- | --- | --- |
| Publisher freshness | Age of `updated_at` in `<run-dir>/stats/watch-<session>.json`, falling back to the shared `<run-dir>/stats/watch.json` when no per-session snapshot exists | Under 60 s. The file is rewritten every 30 s (`LOG_ROTATE_CHECK_INTERVAL_MS`), so 60 s is two missed writes |
| Publisher liveness | `pid` in the session's snapshot is running | Always while a session is attached |
| Pipe installed | `tmux list-panes -t "=<session>:" -F '#{pane_pipe}'` (the fact behind the `MONITORING` column's `no-pipe` in `pluk sessions`) | `1` (the `#{pane_pipe}` signal) on a pane of every attached session while tmux is alive. A detached or never-installed pipe-pane leaves the watcher healthy on every other signal here — fresh snapshot, live `pid`, flat counters — while no input can ever reach it, so the log stays silent forever. `--stall-after` treats it as a dead publisher for stream-mode watchers; a capture-mode watcher polls `tmux capture-pane` instead of reading a pipe, so `framesPolled` above 0 exempts it. Only tmux answering that the session is alive and unpiped counts: a missing session, a missing tmux or a wedged server proves nothing (a gone session breaches the freshness and liveness objectives once the watcher's EOF'd stdin ends it). A session with a live control socket in the run dir is judged on the `piped` field of its host's `info` reply instead of tmux, and a host that does not answer proves nothing |
| Publisher attribution | `session` field in `stats/watch-<session>.json` names the subscribed session | Always; a snapshot naming another session is no evidence for this one. On the shared-file fallback (no per-session snapshot) the check only proves *some* watcher in the run dir is alive — a live sibling can mask a dead one, so exact checks need watchers that write per-session snapshots, or a run dir per watcher |
| Capture health | `captureFailures` in `stats/watch.json` (watch `--capture`) | 0 over any period — `framesPolled` advancing with `captureFailures` flat. The watcher exits after 60 consecutive failed polls or 60 s of continuous failure, so a broken capture dependency eventually breaches freshness and liveness too |
| Classification coverage | Total `patternMatches` in `stats/watch.json` (sum across detectors) | Advances whenever `linesSeen` advances (stream mode); a flat total while input advances over the objective period is a breach — zero detector hits while input keeps flowing (`classifierMisses` rising is only weak corroboration). In capture mode `framesPolled` and `classifierMisses` rise on every poll even for a static pane, so neither proves input and `--stall-after` does not judge drift there. `--stall-after` treats it as a dead publisher once the flat total has persisted a further full stall window beyond the silence, so an unmatched burst shorter than a further full stall window does not trip it. The match total, not the miss count, carries the objective: arbitrary tool output legitimately matches no detector, so only a flat total with advancing input that *persists* is a breach |
| Sink delivery | `emitErrors` in `stats/watch.json` | 0 over any period; `--stall-after` treats a rising count as a dead publisher |
| Input and classification health | `classifyErrors` and `inputErrors` in `stats/watch.json` (watch; `inputErrors` is stream mode only) | 0 over any period; `--stall-after` treats a rising count as a dead publisher |
| Log integrity | `malformedLines` (subscribe `--diagnostics`) | 0 over any period; `--stall-after` treats a count that keeps rising, with no well-formed event in between, for the whole stall window as a corrupt or interleaved log (one stray line followed by silence does not breach) |
| Schema compatibility | `unknownVersionLines` (subscribe `--diagnostics`) | 0 over any period once a bump's overlap window has closed; a sustained rise means the subscriber is older than the watcher writing the log, so those events — and any rationguard rebuttals they would trigger — are lost while every other objective stays green (`linesRead` advances, the log never goes silent, `bytesBehindTail` is 0, `malformedLines` stays flat because a newer-version line is counted before envelope validation). `--stall-after` treats a count that keeps rising, with no well-formed event this pluk can read in between, for the whole stall window as a breach and exits 1 naming the version skew; a mixed log — readable events still arriving between the skips — restarts the window, so the overlap window's promise that a newer emitter does not stop delivery of the readable lines holds (README, "Schema version bumps") |
| Output survival guards | `outputErrors` in `stats/watch.json` (watch) | 0 over any period; `--stall-after` treats a rising count as a dead publisher |
| Delivery completeness | `rotationGaps` (subscribe `--diagnostics`) | 0 over any period; `pluk subscribe --exit-on-gap` exits 1 the moment it rises, so a supervisor can restart the consumer, with `--from-beginning` to replay the lost lines |
| Delivery timeliness | `bytesBehindTail` (subscribe `--diagnostics` and `stats/subscribe-<session>.json`, falling back to the shared `stats/subscribe.json`) | 0 whenever sampled once the publisher goes quiet. Sustained above 0 — or growing — while `logs/<session>.jsonl` grows means the subscriber is alive but draining slower than the writer, so events (and the rationguard rebuttals they trigger) are delivered arbitrarily late while every other objective stays green; consume faster or reduce log volume. `pluk subscribe --exit-on-lag=<bytes>` exits 1 when the lag stays above `<bytes>` for the `--stall-after` window (30 s by default), so a supervisor can restart or re-scale the consumer before the lag becomes loss. A lag that grows past the kept rotation tail (`PLUK_LOG_KEEP_LINES`) turns into delivery loss: `rotationGaps` rises. `null` is no reading, not zero lag: the tail has not started or the log cannot be stat'd |
| Pattern set provenance | `patternsSource`, `patternsRequested` and `detectorsDisabled` in `stats/watch.json` | `patternsSource` is the set you configured (`patterns-dir` when `patternsRequested` says a `--patterns-dir` was passed) and `detectorsDisabled` is 0; the fallback warning goes to stderr, which `pipe-pane` discards, so this is the only durable signal — and `--stall-after` reads it on its own tick (not only after silence): a `detectorsDisabled` above 0, or a `patternsSource` fallback while `patternsRequested` is true, that has persisted for the stall window is a breach exit, so a busy session with a degraded set no longer reads green on every other objective |
| Log writability | `logRotationFailures` (watch) | 0 over any period; `--stall-after` treats a rising count as a dead publisher |
| Stats writability | `statsWriteFailures` (watch and subscribe `--diagnostics`, and `stats/watch.json` / `stats/subscribe.json` — or their per-session twins — once writes recover) | 0; above 0, a stale freshness reading does not prove the watcher or subscriber died. While the run dir itself is refused by the guard the file can never appear and the counter is unreachable from it — stderr/`--diagnostics` is then the only source (see Triage step 5) |
| Diagnostics channel writability | `diagnosticsWriteFailures` (watch and subscribe `--diagnostics`, and `stats/watch.json` / `stats/subscribe.json` — or their per-session twins) | 0 over any period; above 0, the reader of pluk's stderr went away (a wrapper, service manager or log shipper that spawned pluk died or restarted), so `--diagnostics` health lines and warnings are lost while the process keeps running — restart whatever reads stderr. Without this counter a dead stderr reader crashed `subscribe` outright and read in `watch` as a rising `outputErrors`, blaming event loss |
| Detection/rebuttal liveness | `rationguardWatchers` in `pluk sessions --json` (`RATIONGUARD` column): this user's processes matching `rationguard watch <session>` | Exactly 1 for every session attached with `--rationguard`, always while attached. `?` can also mean a watcher is running under a bin pluk cannot identify (custom `--rationguard-bin` not set in `PLUK_RATIONGUARD_BIN` for this shell): check `pgrep -af 'watch <session>'`. 0 means the session runs with no excuse detection and no rebuttals; see [attach-failure.md](attach-failure.md) |

The table above covers detection and delivery of events to consumers. The
other half of the rationguard rebuttal path — transporting the rebuttal to the
agent over `pluk send` — has its own objectives in
[send-failure.md](send-failure.md).

### Session-less classify pipe

`pluk watch` with no session positional — the `pluk-classify` bin, the form
`@hivecommons/rationguard` shells out to — writes no JSONL log, so it
publishes no `stats/watch.json` (a session-less writer would keep that file
fresh while a session'd watcher is dead). It publishes its own snapshot at
`<run-dir>/stats/classify.json` — initially, every 30 s, and on exit — with
the same health counters a session'd watcher publishes. A consumer that reads
only the pipe's stdout cannot see its stderr, so the snapshot is the only
durable signal for a degraded classify run that still exits 0:

| Objective | Signal | Target |
| --- | --- | --- |
| Classify freshness | Age of `updated_at` in `<run-dir>/stats/classify.json` | Under 60 s while the pipe runs; the file is rewritten every 30 s, so 60 s is two missed writes. The file outlives the process, so a stale file means the pipe exited or hung unless `statsWriteFailures` is above 0 |
| Pattern set provenance | `patternsSource`, `patternsRequested` and `detectorsDisabled` in `stats/classify.json` | `patternsSource` is the set you configured (`patterns-dir` when `patternsRequested` says a `--patterns-dir` was passed) and `detectorsDisabled` is 0; the fallback warning goes to stderr, which a stdout-only consumer never sees, so this is the only durable signal |
| Input, classification, sink and output health | `classifyErrors`, `inputErrors`, `emitErrors`, `outputErrors` in `stats/classify.json` | 0 over any period; a rising `outputErrors` means events are classified but not delivered (for example a closed consumer pipe) |
| Stats writability | `statsWriteFailures` in `stats/classify.json` | 0; above 0, a stale snapshot does not prove the pipe died |
| Diagnostics channel writability | `diagnosticsWriteFailures` in `stats/classify.json` | 0 over any period; above 0, the reader of the pipe's stderr went away, so warnings and `--diagnostics` lines are lost while the pipe keeps classifying — restart whatever reads its stderr |

Concurrent session-less pipes sharing a run dir replace the same
`stats/classify.json`, so its freshness only proves that *some* classify pipe
is alive — use a run dir per pipe when each needs to be scraped independently.

A supervisor that cannot poll the snapshot — a stdout-only consumer like the
rationguard watcher — can instead run the pipe with
`pluk watch --stall-after=<secs>` (or `pluk-classify --stall-after=<secs>`):
the pipe then monitors its own objectives above and exits 1 once a breach has
persisted for the stall window, so the supervisor can restart it on exit
status, exactly as `pluk subscribe <session> --stall-after` does for the
session'd pipeline. The breaches it alarms on are the classify objectives in
the table above: an error counter (`classifyErrors`, `inputErrors`,
`emitErrors`, `outputErrors`) that rose over the stall window — one rise is
enough, the same standard the subscriber's publisher checks apply —
`detectorsDisabled` above 0 or a `patternsSource` fallback from the
configured `--patterns-dir` (the stderr warning a stdout-only consumer never
sees, turned into an exit), or a `stats/classify.json` the pipe has been
unable to rewrite for 60 s (two missed 30 s writes, the freshness objective
above — the pipe itself is the writer, so it knows). A quiet pipe is its
steady state and never triggers it: the conditions are degradations, not
silence. With a session positional the flag is rejected with exit 2 and a
pointer to `pluk subscribe <session> --stall-after`, the session'd
pipeline's alarm.

Consumers that cannot poll the snapshot of a session'd pipeline can run
`pluk subscribe <session> --stall-after=<secs>`: it exits 1 when the log has
been silent that long and the publisher fails the freshness, liveness,
pipe-installed, capture-health, sink delivery, input and classification,
output survival guard, classification coverage, or log writability objectives
above (a capture-mode publisher whose `captureFailures` has risen by
at least 10 since the stall began and is still rising between reads is treated
as dead even while its process runs), or when the session's tmux pane has no
pipe-pane open while tmux is alive — a stream-mode watcher stays fresh, live
and error-free in that state while no input can ever reach it, and only tmux
answering that the session is alive and unpiped counts (a missing session or
an unanswerable tmux proves nothing, and a capture-mode publisher,
`framesPolled` above 0, is exempt; a session with a live control socket is
judged on the `piped` field of its host's `info` reply instead of tmux), or when lines keep arriving that long but none are
well-formed pluk events (the log integrity objective — a corrupt log or a
second writer interleaving it, see [attach-failure.md](attach-failure.md)), or
when every arriving line is from a newer schema version (the
schema-compatibility objective — the subscriber is older than the watcher
writing the log, so all of the session's events are skipped while the log
stays fresh and never silent; readable events arriving between the skips keep
it green), or — unlike the checks above, judged on the subscriber's own
snapshot tick whether or not the log is quiet, because a busy session with a
degraded set never goes silent and its surviving detectors keep the
classification coverage objective green — when the publisher's snapshot shows
a degraded pattern set that has persisted for the stall window:
`detectorsDisabled` above 0, or a `patternsSource` fallback while
`patternsRequested` says a `--patterns-dir` was passed (the pattern-set
provenance objective in the table above), so
a supervisor can restart the pipeline. Liveness is read
from the session's own `stats/watch-<session>.json`; with no per-session
snapshot (a publisher too old to write one) it falls back to the shared
`stats/watch.json`, whose freshness only proves that some watcher in the run
dir is alive (see the Publisher attribution row above for that bound). Delivery
completeness is the one objective it cannot see (a rotation gap delivers new
bytes, so the log is not silent): run the subscriber with
`pluk subscribe <session> --exit-on-gap` to exit 1 the moment `rotationGaps`
rises. Delivery timeliness is the other one: a subscriber that is alive but
behind keeps delivering bytes, so the log is never silent. Run
`pluk subscribe <session> --exit-on-lag=<bytes>` to exit 1 when
`bytesBehindTail` stays above `<bytes>` for the `--stall-after` window (30 s by
default); without it, watch `bytesBehindTail` in the snapshot or
`--diagnostics` output instead.

## Triage

1. Is the log file being written?
   ```sh
   ls -l "<run-dir>/logs/<session>.jsonl"; tail -n 3 "<run-dir>/logs/<session>.jsonl"
   ```
   The run directory is `--run-dir`, else `PLUK_RUN_DIR`, else
   `$XDG_RUNTIME_DIR/pluk` when set, else `<tmpdir>/pluk-<uid>` (`<tmpdir>` is
   `$TMPDIR` when set, otherwise `/tmp`; `<uid>` is the current user's uid):
   ```sh
   ls -l "${PLUK_RUN_DIR:-${XDG_RUNTIME_DIR:+$XDG_RUNTIME_DIR/pluk}}"/logs/   # with XDG_RUNTIME_DIR set
   ls -l "${PLUK_RUN_DIR:-${TMPDIR:-/tmp}/pluk-$(id -u)}"/logs/             # without it
   ```
   Subscribers must use the same run directory as the publisher.
   The default location is volatile storage: `$XDG_RUNTIME_DIR`
   (`/run/user/<uid>` under systemd) is a tmpfs wiped on reboot and removed
   on full logout, and `<tmpdir>` (`/tmp`) is tmpfs or age-cleaned by
   systemd-tmpfiles on many distros. An empty `logs/` after a reboot or full
   logout means the state was destroyed, not that nothing was monitored;
   point `PLUK_RUN_DIR` at persistent storage before an incident if the
   logs and stats need to survive one.
2. Did `pluk subscribe` exit with `Timeout waiting for <path>`? The log did not
   appear within 60 s: the session was never attached, the name differs, or the
   run directory differs. See [attach-failure.md](attach-failure.md).
3. Re-run with `--verbose` to see rotation and resume messages on stderr.
4. Turn on local health counters (stderr, one JSON line per period, no session
   names or output): `--diagnostics` or `--diagnostics=<secs>`.
   Every line carries a `ts` field (ISO 8601 wall-clock time), so a redirected
   stderr stream can be aligned with the incident timeline.
   | Counter | Meaning if high |
   | --- | --- |
   | `captureFailures` rising with `framesPolled` (watch `--capture`) | Pane gone, wrong `--pane`, tmux unreachable, or tmux server wedged (accepts the socket but `capture-pane` exceeds the 5 s query timeout — the `PLUK_TMUX_QUERY_TIMEOUT_MS` default — surfacing as `ETIMEDOUT`); time `tmux list-sessions` and restart the tmux server if it takes more than a few seconds |
   | `framesPolled` = 0 (watch `--capture`) | Watcher not polling; check the `--capture` interval and restart |
   | `eventsEmitted` = 0 while `linesSeen` / `framesPolled` rises | Input arrives but nothing classifies, or all events are filtered; if `eventsFiltered` also rises, review `--filter`, else no pattern matches this CLI (`pluk patterns --cli=<cli>`) — a flat `patternMatches` total while input advances is the classification coverage objective (see Objectives) |
   | `classifyErrors`, `inputErrors` (watch) | Malformed input or a broken input stream |
   | `emitErrors` (watch) | The event sink threw; events were classified but not delivered |
   | `outputErrors` (watch) | The watcher's survival guards swallowed a stdout write failure (full disk, closed pipe) or an absorbed exception; the watcher stays alive but its events are not being delivered — fix the sink and restart the watcher |
   | `eventsFiltered` | `--filter` is dropping the types you expect |
   | `malformedLines` (subscribe) | The log contains lines that are not pluk events — a log-integrity objective breach, often two watchers answering one session or a foreign process appending to the same log; `--stall-after` exits 1 while it keeps rising |
   | `unknownVersionLines` (subscribe) | The log carries events from a newer schema version than this pluk reads (`v` above this build's, written by a newer `pluk watch` sharing the run dir); the subscriber warned once on stderr and keeps skipping those lines, so their events never arrive — upgrade pluk to read them (README, "Schema version bumps"); `--stall-after` exits 1 while they keep rising with no readable event in between (the schema-compatibility objective) |
   | `rotationGaps` (subscribe) | The subscriber fell more than the kept lines behind a log rotation, so lines between its last delivered event and the kept tail were never delivered; consume events faster or raise the rotation size, and run with `--exit-on-gap` to turn a rise into exit 1. `logRotations` alone rising is normal |
  | `bytesBehindTail` (subscribe) | Bytes written to the log but not yet read, sampled when the counter is reported: the subscriber is behind the writer right now. 0 when caught up; `null` when the tail has not started or the log cannot be stat'd. Sustained non-zero while the log grows means events are delivered late, not yet lost — once the lag passes the kept rotation tail it becomes a `rotationGaps` rise. Consume faster or reduce log volume; `linesRead` flat while `bytesBehindTail` grows means the tail is stuck, not slow |
   | `linesSeen` stuck at 0 (watch, stream mode) | Nothing reaches stdin; re-attach so `pipe-pane` is re-established |
   | `linesRead` = 0 (subscribe) | Log is empty or the subscriber reads the wrong run dir |
5. Is the watcher itself alive and classifying? `pluk watch <session>` keeps a
   latest-process snapshot at `<run-dir>/stats/watch-<session>.json` (no `--diagnostics`
   needed), attributed to the session, plus the shared `<run-dir>/stats/watch.json`
   that every watcher in the run dir replaces. Check the per-session file's
   `updated_at` is within the last 60 s (see Objectives) and `pid` is running;
   a stale file means the watcher exited or hung (the file outlives the process)
   unless `statsWriteFailures` is above 0 (see below). No file at all, while
   events keep flowing, has two causes — the watcher warned on its stderr at
   startup for both, but pipe-pane discards that stderr, so tell them apart
   through the run dir itself:
   - The session label failed pluk's safe-name check (letters, numbers, `_`,
     `-` only — a tmux name containing a space counts): the watcher skipped
     rotation and stats publication rather than derive a log path from the
     unsafe label; rename the session and re-wire the pipe-pane.
   - The run dir was refused by pluk's ownership/symlink guard (a
     foreign-owned dir — `/tmp/pluk-<uid>` or `$XDG_RUNTIME_DIR/pluk`
     pre-created by another user or by root via `sudo` — a symlinked path, or
     a non-directory where the run dir should be): every stats write fails
     inside the watcher, so no snapshot can ever appear, and
     `statsWriteFailures` cannot be read from the file either — writes never
     recover while the guard trips, so stderr/`--diagnostics` is the only
     place the counter appears, and only for a watcher run manually with a
     visible stderr. Check the owner and type of the resolved run dir against
     `id -u`:
     ```sh
     ls -ldn "<run-dir>"
     ```
     and fix it per [run-dir-refused.md](run-dir-refused.md) (point pluk at a
     directory you own with `--run-dir` or `PLUK_RUN_DIR`; do not loosen the
     guard).
   ```sh
   cat "<run-dir>/stats/watch-<session>.json"; kill -0 "$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "<run-dir>/stats/watch-<session>.json")" && echo alive
   ```
   `classifierMisses` rising with `patternMatches` flat means lines arrive but no
   pattern fits this CLI (`pluk patterns --cli=<cli>`) — the classification
   coverage objective breach (see Objectives); in stream mode `--stall-after`
   exits 1 for it. In capture mode both counters rise on a static pane, so check
   the pane itself. If `--cli` and the pattern set are the ones you intended, the
   set itself is out of date: see
   [Bundled pattern set drifted](#bundled-pattern-set-drifted).
   `patternsSource` other than the set you configured (`bundled` or `builtin`
   after a mistyped `--patterns-dir`) or `detectorsDisabled` above 0 (an invalid
   regex in `<cli>.patterns`) means the watcher is classifying with a degraded
   set while the other counters look healthy; a subscriber running with
   `--stall-after` exits 1 for it once it has persisted for the stall window,
   on its own snapshot tick rather than only after silence; fix the file or
   path and re-attach (`pluk patterns --patterns-dir=<dir>` checks the set).
   `logRotationFailures`
   above 0 means the session log could not be rotated (often an unwritable
   `logs/<session>.jsonl`, sometimes one that can no longer be read back —
   unreadable mode, or a size past Node's single-read buffer limit from a
   `PLUK_LOG_MAX_BYTES` set too high) and keeps growing past
   `PLUK_LOG_MAX_BYTES`; fix its ownership and mode (`0600`, owned by you),
   or lower `PLUK_LOG_MAX_BYTES` below that read limit, and re-attach.
   `statsWriteFailures`
   (in `--diagnostics` output, and in the file once writes recover) above 0 means
   the watcher is alive but could not write this file, so a stale file does not
   prove it died; check the run dir is writable. Concurrent watchers on one
   run dir overwrite the shared `watch.json`; tell them apart through the
   per-session files, or use a run dir per watcher (also needed for watchers too
   old to write per-session snapshots).
   For the subscriber side, `pluk subscribe <session>` keeps the same kind of
   snapshot with its `--diagnostics` counters: a session-attributed
   `<run-dir>/stats/subscribe-<session>.json` plus the shared
   `<run-dir>/stats/subscribe.json` that every subscriber in the run dir
   replaces, so a subscriber started by another process can be checked
   without restarting it (which would reset its counters and log position):
   ```sh
   cat "<run-dir>/stats/subscribe-<session>.json"
   ```
   Check the per-session file's `updated_at` is recent and its `pid` is
   running, like the watcher snapshot above. `linesRead` flat while
   `logs/<session>.jsonl` grows means the subscriber is stuck or reads another
   run dir; no `stats/subscribe.json` in the expected run dir means it reads a
   different one. A rising `rotationGaps` means it fell behind a rotation.
   `bytesBehindTail` in the snapshot (or `--diagnostics`) is the live lag
   reading: non-zero while the log grows means the subscriber is draining
   slower than the writer — events are delivered late even though every
   other counter is healthy.
   Concurrent subscribers on one run dir overwrite the shared file — the
   shared file's freshness only proves that *some* subscriber in the run dir
   is alive, so exact checks need the per-session files (or a run dir per
   subscriber, also needed for subscribers too old to write per-session
   snapshots). A present-but-stale snapshot (or one whose counters sit
   flat) can also mean the subscriber's own stats writes are failing, not that
   it is stuck: `statsWriteFailures` above 0 in `--diagnostics` output, or in
   the file once writes recover, means the run dir is not writable for it —
   check that before restarting the subscriber.
   For a `--capture` watcher, a `captureFailures` count that climbed through the
   last snapshots (about 60 more than a healthy run, whatever `framesPolled`
   says — both are cumulative) together with the stderr error
   `capture-pane has failed continuously` means it exited after its pane or tmux
   server failed continuously (exit 1) — restart tmux or re-attach before
   restarting the watcher, or it will exit again for the same reason.
6. Does `pluk sessions` show the session with the expected CLI and state?
   Read the answer carefully:
   - A row with state `no events` means the log exists but no parseable event
     has been written — a dead capture or a failed start (continue with step
     5's watcher snapshot), or an attached session that is simply quiet.
   - The `MONITORING` column judges each row on the session's own
     `<run-dir>/stats/watch-<session>.json` freshness (under 60 s, falling
     back to the shared `<run-dir>/stats/watch.json` only when no per-session
     snapshot exists — the Publisher freshness objective above), so a hung
     watcher reads `stale` even while a sibling watcher in the same run dir
     keeps the shared file fresh. On the fallback the column can only prove
     that *some* watcher in the run dir is alive (see the Publisher
     attribution row).
   - `MONITORING` reading `capture` is a healthy capture-mode watcher: tmux
     is alive, no pipe-pane is open (capture mode polls `tmux capture-pane`
     instead), and the session's own snapshot is fresh. A session run only
     with `pluk watch --capture` has no `logs/<session>.jsonl`, so its row is
     built from that snapshot — `no events`, 0 events, the snapshot's
     `updated_at` as LAST ACTIVITY.
   - A missing row means the session was never attached or watched under
     this run dir; check for a different `--run-dir` / `PLUK_RUN_DIR` on
     either side.
   - Exit 1 with a `cannot read logs dir` warning means the run dir itself is
     unreadable; see [run-dir-refused.md](run-dir-refused.md). Exit 0 with
     "No active pluk sessions found." really does mean nothing is monitored.
   - A stderr warning that `tmux list-sessions failed` means the TMUX column
     is unknowable this run, not that every session died; check the tmux
     server separately (`tmux has-session -t "=<session>:"`).
   - A stderr warning that `control-socket hosts unreachable` (the
     `controlError` key with `--json`) means the named sessions' hosts did not
     answer, so they can show as not alive while still running; check the host
     process before treating the session as ended.

## Common causes

| Symptom | Likely cause | Action |
| --- | --- | --- |
| No events, log not growing | Pipe-pane not active | `tmux list-panes -t "=<session>:" -F '#{pane_pipe}'` should print `1`; re-run `pluk attach <session>`. `pluk subscribe <session> --stall-after=<secs>` exits 1 for this once the silence reaches the stall window (the pipe-installed objective) |
| Events never match | Wrong `--cli` classifier | Re-attach or re-run `pluk watch` with the right `--cli` (or `--patterns-dir`) |
| Events stopped matching, or a state is misreported, with the right `--cli`, the expected `patternsSource` and `detectorsDisabled` 0 — often right after the agent CLI was upgraded | The bundled pattern set drifted: the CLI changed its output format | See [Bundled pattern set drifted](#bundled-pattern-set-drifted) |
| TUI agent shows no state changes | Pipe-pane stream has no line feeds | Use `pluk watch --capture` to classify whole frames |
| Subscriber sees nothing, log grows | Different `--run-dir` / `PLUK_RUN_DIR` | Align the run directory on both sides |
| Only old events replay, or none | Subscribing from the end of the log | Add `--from-beginning` |
| Filtered out | `--filter` lists the wrong event types | Fix the list or drop the flag |
| Subscriber resumes after a gap | Log rotated at `PLUK_LOG_MAX_BYTES`, keeping `PLUK_LOG_KEEP_LINES` lines | Expected; if history is needed, raise the limits in your shell and re-run `pluk attach`, which forwards them to a fresh pipe-pane watcher (a hand-wired `pipe-pane` must prefix them onto its command) |
| `Refusing to use ...` | Run-dir ownership or symlink check | See [run-dir-refused.md](run-dir-refused.md) |
| No `stats/watch.json`, `pluk sessions` says stale, events still flow | Session label failed pluk's safe-name check, so the watcher skipped rotation and stats publication (it warned on stderr at startup) | Rename the session to letters/numbers/`_`/`-` and re-wire the pipe-pane |
| No `stats/watch.json`, `pluk sessions` says stale, events still flow, and the run dir is foreign-owned, symlinked, or a non-directory | Run dir refused by the ownership/symlink guard; every stats write fails inside the watcher (it warned on stderr at startup) | Check `ls -ldn <run-dir>` against `id -u` and fix per [run-dir-refused.md](run-dir-refused.md) |

## Bundled pattern set drifted

The bundled sets in `patterns/` are written against the output of particular
CLI versions, so a CLI upgrade can change the text they match. Restarting the
watcher does not help: it loads the same patterns.

1. Rule out misconfiguration first. The watcher's `--cli` names the CLI that is
   really running, `patternsSource` in its snapshot is the set you configured,
   and `detectorsDisabled` is 0 (Triage step 5). If any of these is wrong, fix
   that instead.
2. Capture the screen that should have matched, once per affected state (idle,
   working, error, ...), and note the CLI's version:
   ```sh
   tmux capture-pane -p -t "=<session>:" > <state>.txt
   ```
   Remove tokens and private data before sharing or committing a capture.
3. Replay the capture through the current set. No pane is needed, and
   `patternMatches` on the final stderr line shows which detectors matched:
   ```sh
   pluk watch --cli=<cli> --diagnostics < <state>.txt
   ```
   If the detector for that state reads 0, the set has drifted. If it matches
   here but not live, the problem is the input: see the "TUI agent shows no
   state changes" row above.
4. Report it with the
   [pattern request form](https://github.com/hivecommons/pluk/issues/new?template=pattern_request.yml)
   ("Existing pattern set misclassifies output"), including the CLI version and
   the captured lines. pluk has no scheduled check for drift, so these reports
   are how maintainers learn of it.
5. Restore monitoring without waiting for a release. Copy the bundled
   `<cli>.patterns` into a directory of your own, correct the regex, and replay
   the capture with `--patterns-dir=<dir>` until the expected event comes out.
   `pluk attach` has no `--patterns-dir`, so re-wire the pipe by hand; this
   replaces the current watcher and leaves the agent running (use absolute
   paths, and add `--include-raw` if you need `raw_output` events):
   ```sh
   tmux pipe-pane -t "=<session>:" "PLUK_RUN_DIR='<run-dir>' pluk watch <session> --cli=<cli> --patterns-dir='<dir>' >> '<run-dir>/logs/<session>.jsonl'"
   ```
   The snapshot should now read `patternsSource` `patterns-dir`. Re-attaching
   returns the session to the bundled set.
6. Fix the bundled set by following
   [Fixing an existing pattern set](../CONTRIBUTING.md#fixing-an-existing-pattern-set):
   update `patterns/<cli>.patterns` and its inline copy in `src/patterns.ts`,
   and refresh the captures in `test/fixtures/<cli>/` that the tests read.
7. Once a release carries the fix, upgrade pluk, drop your `--patterns-dir`
   copy and re-attach. A tool that bundles pluk, such as rationguard, gets the
   fix only when it releases with the newer pluk.

## Recovery

1. Fix the cause and restart the subscriber; it does not need the publisher
   restarted unless the pipe-pane or watcher itself is the problem.
2. Confirm: send the agent a trivial prompt and watch a new event arrive.
3. If detection regressed on the current release, see
   [release-rollback.md](release-rollback.md) and file a postmortem using
   [postmortem-template.md](postmortem-template.md).
