# Runbook: rolling back a bad pluk release

Merging a `package.json` version bump to `main` makes `auto-release.yml`
create the `v<version>` tag and dispatch `publish.yml` (a manual `v*` tag
push also triggers it). `publish.yml` runs `npm test` against the tagged ref
and then publishes to npm. Tests reduce risk but cannot catch every regression
(for example, behavior that only breaks under a real tmux session, a
downstream consumer's assumptions, or an environment-specific failure). This
runbook covers what to do once a bad version has already reached the npm
registry.

## Who is affected

`pluk` is consumed by:

- Anyone running `npm install -g @hivecommons/pluk` directly.
- `@hivecommons/rationguard`, which bundles `@hivecommons/pluk` as an npm
  dependency and invokes the `pluk-classify` bin from its bundled copy (see
  the README's Consumer Integration section).
- hive hub/spoke agents that call `pluk attach` to wire up monitored sessions.

A broken publish can silently break session monitoring or rebuttal delivery
for all of the above, so treat a bad release as user-impacting, not just a
packaging nit. A released rationguard carries the pluk version it was
published with, so its users keep running the bad code until rationguard
bumps its dependency and cuts its own release — the containment steps below
act on the registry and host installs and do not reach them.

## Detect

- A red `verify-registry` job on a publish run is the automated signal (#697):
  the pipeline failed after publishing because the registry did not serve the
  version, `latest` had not moved to it, or a clean install from the registry
  did not run the CLI. The `notify` job has already opened the maintainer
  issue; start from that run's logs. A green run means these checks passed —
  what is left to catch by hand is a regression the checks cannot see.
- `npm view @hivecommons/pluk versions --json` to confirm what shipped.
- Compare the published `dist/` behavior against the tagged source if the
  regression is not obvious from the changelog/diff.
- Check open issues/PRs for reports referencing the new version number.

## Contain

The npm steps below need an interactive login (`npm login`) as a maintainer
of `@hivecommons/pluk`, with 2FA if the account requires it. `publish.yml`
cannot run them: its Trusted Publishing (OIDC) token only authorizes
`npm publish`, not `npm deprecate` or `npm dist-tag`. If no one on hand has
npm maintainer rights, escalate to an owner listed in `OWNERS` before
spending time on the rest of this section.

1. **Deprecate the bad version** so new installs warn instead of silently
   picking it up:
   ```sh
   npm deprecate @hivecommons/pluk@<bad-version> "Known issue: <short description>, use <good-version> instead"
   ```
2. **Repoint `latest` at the last good version.** Deprecating does not move
   the `latest` dist-tag, so a plain `npm install -g @hivecommons/pluk` still
   resolves to the bad version until a fix ships:
   ```sh
   npm view @hivecommons/pluk dist-tags --json
   npm dist-tag add @hivecommons/pluk@<last-good-version> latest
   ```
   After the fix-forward release publishes, `latest` moves to it automatically.
3. **Do not `npm unpublish`** unless the version is less than 72 hours old and
   npm's unpublish policy allows it — unpublishing an older version can break
   other projects that already resolved to it. Prefer deprecate + forward fix.
4. **Move the GitHub `Latest` badge back.** `publish.yml` creates a GitHub
   release for every published version, and GitHub marks the newest one
   `Latest`, so the release page keeps advertising the bad version after
   npm `latest` moves:
   ```sh
   gh release edit v<last-good-version> --latest
   ```
   Add a line at the top of the bad release's notes pointing at the good
   version (`gh release edit v<bad-version> --notes-file <file>`). Do not
   delete the release or its tag: the tag is what `publish.yml`'s
   `verify-tag` job and the npm provenance record point at.
5. If the bad version broke `pluk attach`/`watch` for active hive sessions,
   tell operators to pin the last known-good version until a fix ships.

   **Before downgrading a host, list its [sessions without
   tmux](../README.md#sessions-without-tmux).** pluk `0.13.0` and earlier
   cannot drive them: `sessions` reads them as `dead`, `send` fails, and
   `attach` (which has no `--backend` flag there and ignores
   `PLUK_SESSION_BACKEND`) starts a second agent in a new tmux session of the
   same name while the first keeps running. Still on the newer version, run
   this for each run dir in use and note every row whose `backend` is present
   and is not `tmux`:
   ```sh
   pluk sessions --json [--run-dir=<path>]
   ```
   If the output has a `controlError` key, a host did not answer and the list
   may be incomplete. If the last good version is `0.13.0` or earlier, do not
   re-attach those sessions with it (step 6). Either leave them until the fix
   ships (their watchers keep running the newer code), or end each one before
   downgrading (`pluk open <session> [--run-dir=<path>]`, stop the agent and
   `exit` its shell) and re-attach it on tmux.

   **If the last good version is `0.14.0` or earlier, find the scripts,
   supervisor units and cron jobs that use what `0.15.0` added.** `0.14.0`
   rejects these instead of ignoring them, so each caller starts failing at
   the downgrade:

   | Caller uses | On `0.14.0` | Change to |
   | --- | --- | --- |
   | `pluk subscribe --exit-on-lag=<bytes>` | Exits 2 at start, so a supervisor restarts it forever and no events are delivered | Drop the flag and watch `bytesBehindTail` in `--diagnostics` or `stats/subscribe-<session>.json` (falling back to `stats/subscribe.json`) by hand |
   | `pluk watch --stall-after=<secs>` (session-less classify pipe) or `pluk-classify --stall-after=<secs>` | Exits 2 at start (`0.14.0` has `--stall-after` only on `subscribe`), so a supervisor restarts it forever | Drop the flag and watch `stats/classify.json` (`updated_at` freshness, `detectorsDisabled`, `patternsSource`, and the error counters) by hand |

   **If the last good version is `0.13.0` or earlier, also find the scripts,
   supervisor units and cron jobs that use what `0.14.0` added.** `0.13.0`
   rejects these instead of ignoring them, so each caller starts failing at
   the downgrade:

   | Caller uses | On `0.13.0` | Change to |
   | --- | --- | --- |
   | `pluk attach --require-capture` | Exits 2 without attaching, which also fails the re-attach in step 6 | Drop the flag and check capture by hand ([attach-failure.md](attach-failure.md), Triage step 3) |
   | `pluk attach --backend=tmux` | Exits 2 without attaching | Drop the flag; `0.13.0` uses tmux only |
   | `pluk attach --backend=libghostty` | Exits 2 without attaching | Disable the caller until that session has ended (leave it until the fix ships, or end it as described above); only then drop the flag. With the flag dropped, `0.13.0` attaches on tmux and starts a second agent of the same name while the first keeps running — the duplicate the note above warns about, which the exit 2 currently prevents. Disable a caller that sets `PLUK_SESSION_BACKEND=libghostty` instead of the flag the same way: `0.13.0` ignores the variable rather than exiting 2, so it creates the same duplicate with no error at all |
   | `pluk subscribe --exit-on-gap` | Exits 2 at start, so a supervisor restarts it forever and no events are delivered | Drop the flag and watch `rotationGaps` in `--diagnostics` |
   | `pluk send --run-dir=<path>` | Exits 2 and types nothing | Set `PLUK_RUN_DIR=<path>` |
   | `pluk sessions --active` | Exits 2 | Drop the flag |
   | `pluk clean` | `Unknown command`, exit 1 | Disable the job; the [run dir grows](run-dir-growth.md) until the fix ships |
   | `pluk open <session>` | `Unknown command`, exit 1 | `tmux attach -t <session>` |

   Then install the last good version:
   ```sh
   npm install -g @hivecommons/pluk@<last-good-version>
   ```
6. **Contain the running fleet.** Steps 1–5 only change what the registry and
   GitHub serve. They do not reach sessions that are already attached: each
   session's pipe-pane watcher is a tmux-server child started once at attach
   time, running the binary `pluk attach` pinned at that moment (the absolute
   `pluk` path found on `PATH`, or `npx --yes @hivecommons/pluk@<version>`
   pinned to the attaching release). A watcher that is already running keeps
   executing the bad code — classifying, and with `--rebuttal=send` typing
   rebuttals into agents — until the session is explicitly re-attached, so:
   1. Enumerate the affected sessions:
      ```sh
      pluk sessions [--run-dir=<path>]
      ```
      or list `<run-dir>/logs/*.jsonl` for each run dir in use.
      Both read the run dir's logs, whose default location is volatile
      storage (wiped on reboot, removed on full logout — see the
      `PLUK_RUN_DIR` row in the README): if the host was rebooted as part of
      the incident or its recovery, the list is empty and which sessions
      were monitored during the bad release can no longer be reconstructed
      from it. Operators who need this list after the fact must have
      pointed `PLUK_RUN_DIR` at persistent storage before the incident.
   2. Re-run `pluk attach <session>` with the original options for each one
      (except the sessions without tmux that step 5 says not to re-attach).
      Re-attaching to an existing session is safe and idempotent (see the
      Recovery section of [attach-failure.md](attach-failure.md)): it
      re-installs the pipe-pane, replacing the running watcher with one
      launched from the now-good pinned binary.
   3. Verify per session that events flow again on the good version: the
      `<run-dir>/logs/<session>.jsonl` log grows, or
      `pluk subscribe <session>` prints new events.
   4. On hosts without a global `pluk`, the watcher runs via
      `npx --yes @hivecommons/pluk@<version>` pinned to the attaching
      release, and `npm deprecate` does not stop `npx` from resolving and
      running a deprecated version. Install the good version on `PATH`
      (which `pluk attach` prefers when resolving the watcher binary) before
      re-attaching there, or new attaches keep pulling the bad release.
   5. Restart the watchers and subscribers that attach did not start.
      Re-attaching replaces only the pipe-pane watcher: a hand-run or
      supervised `pluk watch` (including `--capture`) or `pluk-classify` and every
      `pluk subscribe` keep executing the version they were started with
      until the process exits. After installing the good version, list them
      with their start times:
      ```sh
      ps -u "$(id -u)" -o pid=,lstart=,args= | grep -E '[p]luk (watch|classify|subscribe)( |$)|[p]luk-(subscribe|classify)( |$)'
      ```
      Restart, with the same options, each one that started before the
      install, through its supervisor if it has one. A `capture` row in
      `pluk sessions` is such a watcher: restart it instead of re-attaching
      the session. A restarted subscriber reads only new lines, so events
      logged while it was down are skipped unless it gets `--from-beginning`,
      which replays the whole log to its consumer. Programs that import pluk
      as a library need their own dependency downgraded and a restart. A
      `--capture` watcher on a session without tmux cannot be restarted on a
      version that step 5 says cannot drive it.
7. **Contain bundled consumers.** Steps 1–6 act on the pluk registry entry,
   GitHub and host installs; none of them reach a consumer that bundles pluk.
   A released rationguard carries the pluk copy it was published with, so its
   rebuttal delivery keeps executing the bad code until rationguard bumps
   `@hivecommons/pluk` and releases again. Open an issue in every repository
   that bundles pluk — currently
   [rationguard](https://github.com/hivecommons/rationguard) — naming the bad
   version, the containing good version and the behavior change, so its
   maintainers can bump, retest and release. This is the same
   consumers-to-notify step as the release checklist in `CONTRIBUTING.md`.

## Fix forward

1. Branch from `main`, fix the regression, and add a regression test per
   `CONTRIBUTING.md`.
2. Add a `changelog.d/fixed-<slug>.md` fragment describing the regression and
   the fix, following the existing entries in `changelog.d/`.
3. Bump the version in `package.json`, roll the fragments into a non-empty
   `## X.Y.Z` section of `CHANGELOG.md`, and land the fix through the normal
   PR process (the routine procedure is documented in
   [Releases](../CONTRIBUTING.md#releases)).
4. When the fix changes send or attach behavior, do the **consumers to
   notify** step from the `CONTRIBUTING.md` release checklist: open an issue
   in every repository that bundles `@hivecommons/pluk` — currently
   [rationguard](https://github.com/hivecommons/rationguard) — naming the
   release and the behavior change, so bundled consumers can bump their
   dependency and retest.
5. On merge, `auto-release.yml` tags `vX.Y.Z` and dispatches `publish.yml`,
   which runs the test suite against that tag and publishes automatically.
   If tagging or dispatch fails, see `publish-failure.md`.

## After

- Confirm `npm view @hivecommons/pluk@latest version` matches the new patched
  release (or the pinned good version while the fix is pending).
- Confirm `gh release list --repo hivecommons/pluk --limit 3` shows the
  patched release (or the pinned good version) as `Latest`.
- Confirm the deprecation notice on the bad version is still visible
  (`npm view @hivecommons/pluk@<bad-version>` shows the `deprecated` field).
- Confirm all monitored sessions that were attached during the bad release have
  been re-attached and are emitting events on the good version (`pluk sessions`
  lists them, and each `<run-dir>/logs/<session>.jsonl` grows or
  `pluk subscribe <session>` prints new events).
- Note the incident in the PR/issue that tracked the fix so future readers can
  find the rollback steps that were actually used.
