# Changelog

All notable changes to this project are documented in this file.

## 0.13.0 - 2026-12-21

### Added

- `Subscriber#stats()` and `pluk subscribe --diagnostics` now report `logRotations` (resumes after an in-place log rotation) and `rotationGaps` (resumes where the last delivered line had already been rotated away, so lines in between were lost).
- `pluk subscribe --stall-after=<secs>` exits 1 when the log goes silent and the publisher's `stats/watch.json` is stale or its pid is not running. The monitoring runbook now states freshness and delivery objectives.
- `pluk watch <session>` now reports `logRotations` and `logRotationFailures` in `<run-dir>/stats/watch.json`, so a session log that can no longer be rotated (and grows without bound) is visible without stderr noise.
- `--diagnostics` health lines and `PLUK_LOG_FORMAT=json` stderr diagnostics now carry a `ts` field (ISO 8601 wall-clock time, the same format as events), so a redirected stderr stream can be aligned with an incident timeline.
- `pluk subscribe` now publishes an always-on `<run-dir>/stats/subscribe.json` snapshot of its health counters (`linesRead`, `malformedLines`, `logRotations`, `rotationGaps`) initially, every 30 seconds and on exit, so a running subscriber can be inspected without restarting it with `--diagnostics`.
- `publish.yml` and `auto-release.yml` now open (or comment on) a GitHub issue when the release pipeline fails, and `auto-release.yml` does the same when a version bump has no nonempty `CHANGELOG.md` section and so silently does not tag, so a stopped npm release train reaches a maintainer (#611).

### Changed

- `test/cli-support-matrix.test.js` now fails when the ROADMAP "Recently shipped" or README pattern-files prose list omits a bundled CLI; the ROADMAP line now names IBM Bob (`bob`) (#521).
- The release rollback runbook now says the npm deprecate and dist-tag steps need an npm maintainer login (Trusted Publishing only covers `npm publish`) and moves the GitHub release `Latest` badge back to the last good version.
- The release rollback runbook now contains the running fleet, not just the registry: it enumerates attached sessions (`pluk sessions`), re-runs `pluk attach <session>` to replace each session's pipe-pane watcher with one launched from the pinned good binary, verifies events flow again, and warns that on hosts without a global `pluk` the watcher is `npx`-pinned to the attaching release and `npm deprecate` does not stop `npx`, so the good version must be on `PATH` before re-attaching there.
- The `pluk send` runbook now states delivery objectives (exit 0 per invocation, `tmuxSendFailures` = 0 in `stats/send.json`), bounded to the latest-invocation snapshot the counter actually supports, and the monitoring runbook's Objectives section cross-links them so both halves of the rationguard rebuttal path have stated expectations.
- `pluk subscribe --verbose` now logs each poll that finds the log file missing while it waits for the file to appear.
- CONTRIBUTING.md gains a "CI checks and branch protection" section recording the exact check names the Test matrix reports (`test (ubuntu-latest, 22)` and siblings) and the rule that any matrix change must update `main`'s required status checks in the same PR, after the `os` axis added in #555 renamed the checks and left every PR merge-blocked with green CI (#619). `test/required-checks.test.js` now fails `npm test` when the documented names drift from the matrix, and the Test workflow carries the same warning at the matrix itself.

### Fixed

- attach: a relative `--run-dir` or `PLUK_RUN_DIR` is now resolved against the current working directory, so the `tmux pipe-pane` watcher (which runs in the tmux server's directory) writes to the same log instead of silently losing events.
- `publish.yml` now queues same-tag runs in a per-ref concurrency group and skips `npm publish` with a notice when the version is already on the npm registry, so the publish-failure runbook's manual re-dispatch recovery finishes green instead of failing red against a release that actually shipped.
- `stats/send.json` now carries cumulative `sendFailuresTotal` and `sendAttemptsTotal` so failed sends can be counted over a period.
- `pluk send` now fails with `ETIMEDOUT` after 5 s instead of hanging when the tmux server is wedged, and `pluk subscribe --stall-after` now treats a capture-mode publisher whose `captureFailures` keeps rising as dead.
- `pluk subscribe --stall-after` now treats a rising `classifyErrors` or `inputErrors` in `stats/watch.json` (a publisher whose classifier keeps throwing, or whose input stream keeps erroring, so lines are dropped before becoming events) as a dead publisher, and the session-monitoring runbook lists input and classification health as an objective.
- `pluk subscribe --stall-after` now treats a rising `emitErrors` in `stats/watch.json` (a publisher whose event sink keeps throwing) as a dead publisher, and the session-monitoring runbook lists sink delivery as an objective.
- `pluk subscribe --stall-after` now treats a publisher whose input keeps flowing while its total `patternMatches` stays flat across snapshots for a further full stall window — a monitored CLI changed its output format, so the classifier runs but no bundled pattern matches — as a dead publisher, and the session-monitoring runbook lists classification coverage as an objective.
- `pluk subscribe` now reads a log that did not exist when it started from the first line, so events written before it noticed the file are no longer dropped.
- `pluk subscribe` now exits cleanly (status 0) when its stdout reader goes away, for example `pluk subscribe s | head -n1`, instead of crashing with an unhandled `write EPIPE` stack trace.
- `subscribe()` no longer crashes the host process when the log file never appears and no `'error'` listener is attached; the error is logged instead.
- `pluk send` and `pluk attach` now persist their own send stats; the tmux transport module no longer writes to the run directory. Stats files are unchanged.
- sessions: `pluk sessions` and `--json` now report watcher liveness (`panePiped`, `monitoring`: ok, no-pipe, stale, dead) from tmux `pane_pipe` and the age of `stats/watch.json`. attach: verifies capture after wiring the pipe and prints a warning pointing to `runbooks/attach-failure.md` instead of the success hint when it did not come up.
- `pluk attach` now fails with `ETIMEDOUT` after 5 s instead of hanging forever when the tmux server is wedged, so attach no longer blocks indefinitely (the bound is per tmux call, not transactional: a server that wedges after the session is created can still leave it without capture or a started CLI, so re-run attach, which is safe on an existing session), and the `npx` fallback probe for the pipe-pane binary gives up after 60 s on a stalled network instead of blocking the attach.
- The FOSSA policy-test step now retries for up to 10 attempts (45 s apart) while FOSSA finishes analyzing a freshly pushed base revision, instead of failing PRs red with "Revision for locator ... was not found" when their CI starts within minutes of a merge to `main`; real policy violations still fail immediately (#615).
- `stats/send.json` cumulative totals (`sendAttemptsTotal`, `sendFailuresTotal`) are now updated under a short-lived cross-process lock, so two overlapping `pluk send` invocations — or a rationguard rebuttal racing a manual send, or attach typing its launch keys — can no longer silently drop an attempt or a failure from the transport-health signal the send runbook alerts on.
- A send snapshot whose predecessor existed but could not be read or parsed now carries `sendTotalsReset: true`, so a totals history that restarted from zero is visible to a supervisor instead of reading as failure-free.
- `pluk attach --rationguard` stopped with a pid-targeted `kill` (or by any supervisor: pkill, systemd, container stop) now stops its rationguard watcher instead of orphaning it — the orphan kept reading the session log and, with `--rebuttal=send`, kept typing rebuttals into the agent's terminal after pluk was gone.
- `pluk watch` and `pluk subscribe` stopped with SIGTERM now run their shutdown path (final `stats/watch.json` write and final `--diagnostics` summary) exactly as Ctrl+C does; Node's default SIGTERM disposition used to kill them with a signal death and silently drop the final telemetry.
- `pluk subscribe --stall-after` now also exits 1 when lines keep arriving for the stall window but none are well-formed pluk events (`malformedLines` rising — a corrupt log or a second writer interleaving it, previously dropped silently while every stated objective stayed green), and the session-monitoring runbook lists log integrity as an objective.
- `pluk watch` now counts failed `stats/watch.json` writes as `statsWriteFailures` in its `--diagnostics` snapshot, so a healthy watcher that cannot write its stats file is distinguishable from a dead one.
- `pluk watch <session>` now also publishes a session-attributed `stats/watch-<session>.json` snapshot (same counters plus a `session` field) alongside the shared `stats/watch.json`, and `pluk subscribe --stall-after` checks that per-session snapshot first, so a live sibling watcher sharing the run dir can no longer mask the subscribed session's dead publisher. With no per-session snapshot (a publisher too old to write one) the check falls back to the shared file and keeps its previous whole-run-dir semantics, except that a shared snapshot attributed to a different session now counts as no evidence. The README and the session-monitoring runbook state the shared-run-dir bound of the fallback.
- `pluk attach --rationguard` now registers its SIGINT/SIGTERM handlers before spawning the rationguard watcher, so a signal arriving in the instant between spawn and registration no longer kills attach with the default disposition and orphans the watcher.

## 0.12.0 - 2026-11-09

### Added

- Added a bundled `bob` (IBM Bob Shell) pattern set for `pluk watch --cli=bob` and `pluk attach --cli=bob` (`--dangerous` maps to `--approval-mode yolo`), derived from captured Bob Shell 1.0.6 sessions in `test/fixtures/bob/` (#400).
- Add opt-in `PLUK_LOG_FORMAT=json` for consistent pluk stderr diagnostics while preserving readable text output.
- Publish bounded local watcher detector counters and process-local tmux send failures as private, atomic JSON snapshots under the run directory.
- Added an advisory `Mutation (advisory)` workflow that runs `stryker.config.json`: pull requests mutate only changed `src/` files, the nightly run mutates the full tree from scratch; report-only and not a required check (#405, #423).

### Fixed

- attach: an empty `--dir=` is now rejected with `--dir requires a non-empty path` instead of silently resolving to the current directory
- watch: an empty `--pane=` is now rejected with `--pane requires a non-empty tmux target` instead of letting tmux resolve the empty target to the most recently active session
- cli: every value flag now rejects an empty `--flag=` value centrally in the argument parser (exit 2, `--<flag> requires a non-empty value`); `--run-dir=` still means "use the default"
- sessions: the "Run dir:" hint in the empty-sessions message now displays the resolved default instead of raw whitespace when `--run-dir` or `PLUK_RUN_DIR` contains only whitespace
- `PLUK_LOG_MAX_BYTES` and `PLUK_LOG_KEEP_LINES` now require a positive integer; a fractional value such as `0.5` falls back to the default instead of silently keeping every line (#451).
- watch: when stdin reaches end of input while a state verdict is still deferred by the debounce, the process now waits for the flush and emits it instead of exiting with the verdict lost (#453).
- watch/patterns: a `--patterns-dir` whose `<cli>.patterns` is missing or unreadable, or a pattern that is not a valid regular expression, is now reported on stderr instead of silently falling back to the bundled set or disabling the detector (#457).
- subscriber: the re-read after a log rotation is bounded by the file size seen at entry as well as by end-of-file, so no single faulty exit condition can turn it into an unbounded allocation loop; the nightly `src/subscriber.ts` mutation shard no longer takes its runner down before writing a report (#479).
- subscribe/watch: a log rotation landing between the subscriber's head check and its read no longer consumes a stale chunk of the new tail, which skipped the lines between the old offset and the kept tail (#486).
- subscribe: a resume that reads the log while another process is mid-rotation (kept tail written, old bytes not yet truncated) is re-checked and retried instead of replaying leftover old bytes as duplicate or malformed events (#488). A resume after rotation now waits one poll interval (~200 ms) before accepting the kept tail.
- The subscriber now fingerprints the log head from the first chunk it reads on an initially empty log, so a rotation landing right after that read is detected instead of silently losing events (#492).
- classifier: tool_call_completed duration_ms now parses minute-form durations such as (1m 23s) and yields '' instead of "NaN" for a malformed seconds field (#494).
- attach: `--dir=<path>` now fails before creating the tmux session when the path is not an existing directory, instead of tmux silently starting the agent in `$HOME`; relative paths are resolved against the current working directory
- attach: `PLUK_LOG_MAX_BYTES` and `PLUK_LOG_KEEP_LINES` set in the shell running `pluk attach` are now forwarded to the `tmux pipe-pane` watcher, which runs under the tmux server's environment; previously they were ignored and rotation always used the 10 MiB / 5000-line defaults (#406).
- `pluk attach` now checks the pipe-pane command size before creating the tmux session, so an oversized `PLUK_LOG_MAX_BYTES` / `PLUK_LOG_KEEP_LINES` no longer leaves an orphaned session; the error message now names those variables.
- Include `bob` in npm keywords so users can discover pluk by every bundled CLI name.
- watch: `--capture` above 2147483647 ms is now rejected with exit 2 (and capped for library callers) instead of overflowing Node's timer limit into a 1 ms `tmux capture-pane` hot loop (#449)
- `pluk watch --capture --pane=<target>` now stamps emitted events with that pane instead of the default `"0"`.
- run dir: an empty `--run-dir=` or `PLUK_RUN_DIR` is treated as unset instead of resolving logs relative to the current directory
- `pluk --help`'s manual `tmux pipe-pane` example no longer uses the `-o` toggle (which closes an existing pipe and opens nothing) and now prefixes `PLUK_RUN_DIR=` like the README example.
- Fixed the `Mutation (advisory)` run aborting in Stryker's dry run: the `src/attach.ts` source-text guards in `test/cli-support-matrix.test.js` now skip under `PLUK_UNDER_STRYKER=1`, which `stryker.config.json` sets, so instrumented source no longer fails the initial test run before any mutant is measured (#425).
- Fixed the `Mutation (advisory)` run never measuring `src/subscriber.ts`: the line-range guard in `test/mutation-workflow.test.js` now skips under `PLUK_UNDER_STRYKER=1`, so Stryker's instrumented copy of the file no longer fails the dry run of both subscriber shards before any mutant is tested.
- Fail `pluk attach` with an error when the pipe-pane watcher command would not fit tmux's 8 KiB format buffer, instead of letting tmux pipe an empty command and silently turn event logging off.
- `pluk sessions` no longer reports `STATE`/`CLI` as `unknown` for a working session when 50 or more tool or error events follow the last state change.
- `pluk sessions` no longer slows to seconds per session on a rotation-sized log whose last state change has scrolled out of the tail window; the marker scan past the window keeps only the markers it is looking for (#403).
- attach: `splitShellWords` keeps a backslash before ordinary characters inside double quotes (POSIX semantics) instead of dropping it (#387)
- attach: `splitShellWords` treats a backslash-newline as a POSIX line continuation, removing both characters outside quotes and inside double quotes instead of keeping a literal newline (#391)
- Stryker now type-checks mutants with `@stryker-mutator/typescript-checker` and runs tests against a `tsc --noCheck` build, so type-error mutants are reported as compile errors instead of killed (#421).
- watch: sink (`onEvent`) failures are counted in a new `emitErrors` diagnostics counter instead of `classifyErrors` (#388)
- `pluk watch` without a session name no longer rotates `logs/stdin.jsonl`; log rotation is now armed only when a session is given explicitly (#416).
- `pluk watch` in stream mode now emits `working → idle` once the 2 s debounce window elapses; previously an end-of-turn repaint that landed inside the window left the state stuck on `working` until more output arrived (#418).
- run dir: a whitespace-only `PLUK_RUN_DIR` environment variable is now treated as unset, matching `--run-dir`, so it resolves to the default run dir instead of a blank path
- run dir: a whitespace-only `--run-dir=` is now treated as unset, matching the behavior of empty values, so `--run-dir=" "` now resolves to the default run dir instead of the current directory
- Reject whitespace-only CLI value flags with exit code 2, preserving the existing `--run-dir` exception and whitespace in nonblank values.

### Security

- Preserve literal tmux formats in attach watcher commands, paths, and forwarded log rotation settings instead of expanding them before shell execution.
- Keep hash and style-like literals intact on tmux 3.0/3.1 by using the older literal modifier instead of the tmux 3.2-only character modifier.
- Dev-only: `package.json` now overrides `minimatch` (^11.0.1) and `typed-rest-client > qs` (^6.17.1) inside the `@stryker-mutator/core` subtree so `npm audit` is clean again; the published package has no runtime dependencies and is unaffected (#498).

## 0.11.0 - 2026-10-26

### Breaking: stricter CLI parsing

Scripts relying on input silently accepted by 0.10.0 must correct it before upgrading. The following now exit with code 2:

- Unknown or misspelled `--flags`, such as `--captur=50` (#346).
- Flags belonging to another subcommand, such as `send --capture=50` (#348).
- Boolean flags with values other than `true` or `false`, such as `--enter=1`; use `--enter=false` to disable a flag (#338).
- Invalid `--diagnostics` intervals, including non-numeric, non-positive, `false`, and values above 2147483 seconds (#342).

### Added

- Added a bundled `omp` (Oh My Pi) pattern set for `pluk watch --cli=omp`.
- `pluk watch` now warns once on stderr when the `--cli` name has no pattern set, and `pluk patterns --cli=<name>` reports `no pattern set` instead of printing an empty set.

### Changed

- `pluk attach` now writes its progress, warnings and status messages to stderr, and the JSONL event schema is documented in the README as a stable surface.
- Releases publish to npm via Trusted Publishing (OIDC) through the `npm` GitHub Environment; the `NPM_TOKEN` secret is no longer used (#303).

### Fixed

- Diagnostics written to stderr no longer carry ANSI colour codes unless stderr is a TTY and `NO_COLOR` is unset; a small leveled `log()` helper is added in `src/diagnostics.ts`.
- `pluk sessions` no longer reports STATE/CLI as unknown when `raw_output` events (from `pluk attach` with raw capture) flood the log tail; raw lines are skipped when sizing the tail window.
- `pluk patterns` and `pluk subscribe` now derive the builtin CLI fallback list from `BUILTIN_PATTERNS`, so it includes codex and aider and cannot drift.
- `pluk subscribe` and `pluk watch` now reject an empty `--filter=` value with an error (exit 2) instead of silently ignoring it.
- `pluk watch` now emits `raw_output` events when no pattern set exists for the chosen `--cli`, as its warning promises, without needing `--include-raw`.
- Log rotation now also enforces `PLUK_LOG_MAX_BYTES`: after trimming to `PLUK_LOG_KEEP_LINES`, the oldest kept lines are dropped until the log fits under the byte cap, so it no longer stays over the cap and gets rewritten every 30s.
- `pluk patterns` now honors `--patterns-dir`, so a custom pattern set is shown (and its CLI names listed) instead of a false "no pattern set".
- `tool_call_started` events no longer cut an emoji or other astral character in half at the 120-character `input_preview` limit; truncation now counts code points, so the preview never ends in an invalid lone surrogate.
- `tool_call_started` events no longer cut a ZWJ emoji sequence, flag or base-plus-combining-mark character in half at the 120-character `input_preview` limit; truncation now counts grapheme clusters.
- `pluk sessions` no longer shows `NaNd ago` (or sorts a session first) when a log event carries an unparseable `ts`; such timestamps are ignored for last activity.
- `pluk attach` no longer word-splits `pluk`/`rationguard` paths resolved from `PATH` when they contain spaces; the resolved path is shell-quoted so the pipe-pane, rationguard spawn, and watcher cleanup pattern see a single word (#274).
- Bare value-taking flags (e.g. `pluk send s --text hello`, `--run-dir /tmp/x`, `--filter x`) are now rejected with exit code 2 and a `--flag=<value>` hint instead of being parsed as the string `true` (which typed `true` into the agent pane); fixes #278.
- Log rotation now applies the `PLUK_LOG_MAX_BYTES` cap even when the log has fewer than `PLUK_LOG_KEEP_LINES` lines (#283).
- `pluk watch --capture=<ms>` now rejects fractional intervals such as `--capture=1.5`, accepting only positive integers as documented (#291).
- `tool_call_completed` events now report `duration_ms` in milliseconds (`(2.3s)` → `2300`) instead of passing the on-screen seconds figure through unchanged (#294).
- `pluk subscribe` without `--from-beginning` no longer replays the kept tail of the log as new events when the log is rotated before the first new line arrives; the subscriber now remembers the last line already in the file at start-up and resumes after it.
- `pluk send --session=<name>` / `pluk-send --session=<name>` no longer drops a positional text word that happens to equal the session name; the leading positional is treated as the session only when `--session` is absent.
- `pluk sessions` now prints the `LAST ACTIVITY` and `EVENTS` headings with a gap between them and aligns every row with its column heading; the table matches the README example again.
- `pluk attach --rationguard` now scopes its stale-watcher reap (`pgrep -f`) to the invoking user's processes, so another user's process with a matching command line no longer makes `kill` fail and abort the attach before the rationguard watcher starts.
- `pluk attach --cli=copilot` now launches the standalone `copilot` CLI (the `gh copilot` extension was retired) and `--dangerous` maps to `--allow-all-tools` for it.
- `pluk --help`, `pluk sessions` and `pluk patterns` no longer emit ANSI colour codes when stdout is not a TTY or `NO_COLOR` is set; previously only stderr was gated.
- `pluk attach` now wires `tmux pipe-pane` before launching the CLI, so start-up output (trust dialog, login prompt, model line) is classified instead of lost (#331).
- Document the real `PLUK_RUN_DIR` default (`$XDG_RUNTIME_DIR/pluk`, else `/tmp/pluk-<uid>`) in the README and the session-monitoring runbook (#333).
- `pluk send` no longer loses a trailing `;` (tmux treats an argument ending in `;` as a command separator); the text now reaches the pane byte-for-byte (#335).
- Boolean flags such as `--enter`, `--literal`, `--verbose` and `--dangerous` now reject values other than `true`/`false` (e.g. `--enter=1`) with exit 2 instead of silently turning the flag off; `--flag=false` is the explicit off spelling.
- `pluk attach` now warns on stderr when `--command`, `--cli-args` or `--dir` are passed for a tmux session that already exists, instead of silently ignoring them (#340).
- `watch`/`subscribe --diagnostics=SECS`: a non-numeric, non-positive or `false` value (`abc`, `0`, `-5`, `5min`, `false`) used to silently run at the 60s default; it is now rejected with exit 2, as are values above 2147483 s that would overflow `setInterval` (#342).
- Cap very large finite periods passed to the `startDiagnostics` library API at Node's maximum timer delay (2147483.647 seconds) instead of overflowing into a 1 ms reporting loop; the CLI already rejects out-of-range `--diagnostics` values with exit 2 (#344).
- `pluk` now rejects unknown or misspelled `--flags` (e.g. `--captur=50`, `--entr`) with an error (exit 2) instead of silently ignoring them.
- `pluk watch --capture` now bounds each `tmux capture-pane` poll with a timeout so a hung tmux server is counted as a capture failure (visible in `--diagnostics`) instead of freezing the watcher silently (#353).
- `pluk attach --rationguard` no longer aborts a half-wired session when a stale watcher PID has already exited before `kill`; stale watchers are reaped per PID, already-gone PIDs are ignored, and other kill failures print a warning and continue.
- `pluk attach --dangerous` now passes `--yolo` to gemini and `--yes-always` to aider; a CLI with no known auto-approve flag now prints a warning even without `--verbose`.
- `pluk attach --dangerous` now launches goose with `GOOSE_MODE=auto` instead of the nonexistent `--non-interactive` flag, which made goose exit on an unknown argument.
- Subscriber tail mode preserves a partially written event at startup and delivers it once its terminating newline is appended, instead of dropping it.
- Classifier reports the tool name for Claude tool lines such as `● Bash(ls)` instead of mistaking the one-word argument for a `(kind)` suffix.
- attach: the `--dangerous` restart hint for an existing session now includes `--cli-args` (#370).
- `pluk attach` now validates the CLI command and arguments before creating the tmux session, so a bad `--cli-args` (e.g. an unterminated quote) is reported as a usage error (exit 2) instead of leaving an orphaned session with pipe-pane attached.
- `pluk sessions` now widens the SESSION and CLI columns to fit the longest value, so rows with long session or CLI names stay aligned with the header (#375).
- attach: `splitShellWords` keeps explicitly empty quoted arguments (`""` / `''`) instead of dropping them, so `--cli-args`/`--command` argv is no longer shifted (#381)
- `pluk attach --rationguard` now also kills existing watchers that were started with a custom `--rationguard-bin`, so re-attaching no longer stacks duplicate watchers.
- `pluk attach` rejects invalid `--rebuttal` values with exit code 2 before touching tmux, and warns when `--rebuttal` or `--rationguard-bin` is ignored without `--rationguard` (#280).
- Reject flags that belong to another subcommand with exit 2 and a command-specific help hint instead of silently ignoring them (including flags passed to `version`). Valid invocations are unchanged; help now lists all supported per-command flags, and a table-driven unit test checks every command against the flag union (#348).
- Mark `command_received` as reserved in the event documentation: `pluk send` / `pluk-send` does not currently emit it.
- Keep `Classifier.commandReceived()` sequence numbers in an independent, increasing command counter without changing subsequent classified or raw-output event sequence numbers.
- `pluk attach --cli=omp --dangerous` now passes `--approval-mode yolo` as two arguments; previously omp received a single `--approval-mode yolo` token and the flag had no effect.
- `pluk --help` and the README no longer point to a Go pluk binary; the `subscribe` help line now names `pluk watch` as the usual publisher.
- `--help` / `-h` after a subcommand (for example `pluk watch --help`) now prints usage and exits 0 instead of being ignored.
- `--help` anywhere is always treated as a help request (as it was before, via `parseArgs`), even inside `pluk send` text. A bare `-h` after the `send` session positional is passed through as text.
- `pluk watch --capture --include-raw` now emits `raw_output` events (once per changed frame) instead of silently ignoring the flag.
- `pluk watch` now warns on stderr when `--pane` is passed without `--capture`, and `--capture=` (empty value) is rejected with exit 2 instead of silently selecting stream mode.

### Security

- `SECURITY.md` now names `security@hivecommons.dev` (the organization's published `security.txt` contact) as the primary channel for reporting vulnerabilities, so the policy has a working private route whether or not GitHub private vulnerability reporting is enabled for the repository.

## 0.10.0 - 2026-10-10

### Added

- Added `test/cli-presentation-branches.test.js` and a `stdout-throw` fault kind in `test/fixtures/inject-fault.mjs`, pinning the `pluk watch` onEvent console.log guard, the `sessions` default run-dir and idle-row coloring, and the `patterns` default CLI and `(none)` placeholder (#195).
- `npm test` now fails on a `changelog.d/` fragment whose filename is not `<category>-<slug>.md` (category one of added/changed/deprecated/removed/fixed/security) or whose body is empty or not a markdown bullet list, so malformed fragments are caught on the PR instead of at release roll.
- Added a blameless postmortem template to the runbooks for bad releases and publish incidents.
- Added a runbook for recovering from a failed publish pipeline run, by failing job.
- Added an index for the runbooks and linked it from CONTRIBUTING.md.
- Added a runbook for diagnosing `pluk send` failures and text that does not reach the agent.
- Added a runbook for diagnosing a monitored session that stops producing events, using the `--diagnostics` counters.
- Pin the Subscriber size-shrink rotation fallback with a deterministic test: a kept tail whose leading bytes match the old head fingerprint must still be detected and resumed without replay.
- Added `test/tmux-contract.test.js`, which runs the tmux seam against a real tmux server on a private socket (skipped when tmux is not installed), so tmux-semantics regressions like #105 and #169 are caught by `npm test`.

### Changed

- CI now tests against Node 26 in addition to Node 22 and 24 (#159).
- Declared `engines.node >=22` in `package.json` and updated CONTRIBUTING.md to match: Node 20 is end-of-life and has not been in the CI matrix since the coverage gate landed. `npm install` on Node 20 now warns; a test keeps the engines floor, the Test matrix and CONTRIBUTING in sync.
- Added the dist-tag step to the release rollback runbook so the latest tag is restored to a known-good version.
- `test/tmux-contract.test.js` now fails instead of skipping when `tmux` is missing and `CI` is set, so the real-tmux lane cannot silently go dark in CI; set `PLUK_TMUX_OPTIONAL=1` to skip it deliberately.

### Fixed

- `pluk watch --capture` now rejects zero, negative and non-numeric intervals instead of busy-looping `tmux capture-pane`; `watch()` falls back to the default interval for invalid values (#147).
- Every tmux target pluk uses is now an exact session match (`-t =<session>`), so a session name can no longer resolve to a different session by prefix or be read as `window.pane`; session names may no longer contain `.`. `pluk send` and `attach` put `--` before the text, so text beginning with `-` is no longer parsed as tmux flags (#169).
- `pluk attach --rationguard-bin` / `PLUK_RATIONGUARD_BIN` is now validated before the session is created, and the rationguard watcher reports spawn errors and propagates its exit code instead of crashing with an unhandled `ENOENT` (#171).
- `pluk subscribe` no longer corrupts multi-byte UTF-8 characters (such as `✻`) that straddle a 16 KiB read boundary into U+FFFD (#170).
- Anchored the bare `429` in `RATE_LIMIT_PATTERN` for aider, codex, gemini and goose so ordinary output such as `Read 1429 lines` no longer emits false `rate_limit` events (#172).
- Fixed `pluk attach`, `pluk send` and `pluk watch --capture` failing on pane-type tmux commands: the exact session target is now `=<session>:`, which `send-keys`, `pipe-pane` and `capture-pane` accept (#188).
- Fixed `watch()` stream mode leaking the input stream 'error' listener: `stop()` now removes it and is idempotent (#193).
- Fixed `pluk sessions` showing `CLI = unknown`: `state_change` events now carry the `cli` field (#197).
- Fixed log rotation dropping lines appended while a session log was being trimmed, and tailing subscribers replaying the kept tail as duplicate events when they polled mid-rotation (#199).
- `pluk watch` and `pluk subscribe` now reject unknown or empty `--filter` event types with exit code 2 instead of silently matching nothing (#200).
- `pluk sessions` EVENTS column now counts only log lines that parse as valid events, ignoring malformed lines (#203).
- Require a nonempty CHANGELOG section before publishing a tagged version, and create its GitHub release from the curated notes after npm publication. Existing releases are left untouched.
- `stripANSI` now also removes residual control bytes (bare BEL/backspace, a dangling ESC, DEL) left by truncated or malformed sequences, so they no longer reach event payloads (#167).
- Fixed `pluk subscribe` missing an in-place log rotation when the kept tail is larger than its read offset, which produced a malformed fragment and duplicated events: rotation is now also detected when the log's leading bytes change (#208).

### Security

- `pluk attach` now pins its `npx --yes @hivecommons/pluk` pipe-pane fallback to the running package's own version instead of fetching whatever `latest` the registry serves, so an attach can no longer pull in an unreviewed release at runtime.
- `pluk attach --rationguard` no longer falls back to `npx --yes @hivecommons/rationguard` (unpinned `latest`) when `rationguard` is missing from `PATH`. It now fails before creating the tmux session with install instructions; operators who want a registry fetch choose the exact command and version themselves via the new `--rationguard-bin=<cmd>` flag or `PLUK_RATIONGUARD_BIN`.
- `pluk subscribe --verbose` now strips terminal control characters from event fields before echoing them, and `stripANSI` recognises the full ECMA-48 set (OSC terminated by ST, RIS, DCS/APC/PM/SOS strings, CSI with intermediate bytes, 8-bit C1 controls). Previously a monitored agent could print a `model` line carrying such sequences and have them replayed raw into the operator's terminal and persisted into every event payload.

## 0.9.0 - 2026-10-02

### Added

- `pluk watch` and `pluk subscribe` accept `--diagnostics[=secs]`, an opt-in, local-only health summary (bounded counters for capture failures, swallowed input errors, malformed/filtered lines and emitted events) written as JSON lines to stderr; the same counters are exposed via `watch(...).stats()` and `Subscriber#stats()` (#102).
- Add `runbooks/release-rollback.md` documenting how to contain and fix
  forward a bad `@hivecommons/pluk` npm release (deprecate/pin/fix-forward),
  since `publish.yml` auto-publishes on tag push with no rollback procedure
  documented for downstream consumers (rationguard, hive agents).

### Fixed

- Bound local session event-log growth for long-running sessions: `pluk watch` now periodically rotates its JSONL log once it exceeds a size threshold (default 10MiB via `PLUK_LOG_MAX_BYTES`), trimming it down to the last N lines (default 5000 via `PLUK_LOG_KEEP_LINES`).
- Fixed `publish.yml` so the test suite runs on the tagged ref before `npm publish`, closing the gap where a tag push could publish an untested package.
- `pluk attach` on a session that already has pluk attached no longer turns event logging off: `tmux pipe-pane` is now invoked without `-o` (a toggle that closes an existing pipe without opening a new one), so a repeat attach replaces the watcher instead of silently stopping it.
- `pluk subscribe` (and every `Subscriber` consumer, including the rationguard watcher) no longer stalls permanently after `pluk watch` rotates the session log: a tail whose byte offset is past the shrunken file now re-reads the kept tail and resumes exactly after the last line it already delivered, instead of reading zero bytes forever.
