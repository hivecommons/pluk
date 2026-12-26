# Runbook: the nightly mutation run did not measure every selected shard

The `Mutation (advisory)` workflow (`.github/workflows/mutation.yml`) runs
nightly at 05:00 UTC and on manual dispatch. It is deliberately advisory —
no score can fail a run and every Stryker shard is `continue-on-error` — so
a nightly that did not measure everything used to finish green with nothing
but `Not measured` summary lines, and was only ever found by someone looking
(#425, #462, #496, #662). A final `notify` job now fails red and opens (or
comments on) a tracking issue whenever the run came short of a full report:

- `Mutation nightly produced no report` — nothing was measured: the
  `select` job failed, or it selected files but no shard uploaded a
  `mutation-report-` artifact (#669).
- `Mutation nightly produced an incomplete report` — only some of the
  selected shards produced a report; the rest timed out or failed before
  Stryker wrote one (#752: a scheduled run that measures only part of the
  tree must not finish green).

The gate counts reports, not scores: a shard that measured with a low or
failing score never alerts, and pull requests are unaffected (the workflow
has no pull-request trigger).

## Detect

An open issue titled `Mutation nightly produced no report` or `Mutation
nightly produced an incomplete report`, a red `Mutation (advisory)` run, or
a nightly whose run-level summary counts shards as not measured.

## Triage

```sh
gh run list --workflow mutation.yml --limit 5
gh run view <run-id> --log-failed
```

- **`select` failed**: the file-selection step errored — a failed checkout,
  a `git ls-files`/`jq` error, or another tooling failure on the runner (a
  file with no `mutation-shard-cut` comment, or with several, is not a
  failure: `select` lists whole files and cut shards alike, and its own
  tests pin both paths). The log names the exact cause; fix it on `main`.
- **No shard produced a report**: open any shard's log. The usual causes are
  `npm ci` failing after a dependency or runner-image change, or Stryker
  exiting non-zero on every shard (a dry-run or config error, as in #425 and
  #496). Fix the cause on `main`, then re-dispatch below.
- **Only some shards produced a report**: the unmeasured shard(s) exceeded
  the 240-minute step bound or failed on their own (#662 tracked the
  original episode and #674 raised the bound; #752 made the shortfall red
  instead of a quiet per-shard degraded state). Open the unmeasured shard's
  log: a step timeout means the shard outgrew its window (split the file
  with a `mutation-shard-cut` comment, or split the file itself as #725 did
  for `src/cli.ts`), while a Stryker failure names its own cause. Fix on
  `main`, then re-dispatch below.
- **A shard died minutes in with its Stryker step `cancelled`** ("The
  operation was canceled."), every later `if: always()` step skipped, and no
  log beyond that: the runner agent itself was killed, and a mutant run by
  the suite is the likely killer. If the same shard dies this way night after
  night, it is not a flake. Look for a test that reaches a real process-killing command:
  `attach --rationguard` reaps stale watchers with `pgrep -u <uid> -f
  <pattern>` + `kill`, and a mutant that empties or widens the pattern makes
  that pair kill every process of the runner user. #764 was
  `test/control-edges.test.js` running attach with the real `pgrep` and `kill`
  (the `src/attach.ts:1-380` shard on 2026-12-25 and 2026-12-26). Every attach
  test must shadow both on its stub PATH (`test/helpers/attach-stubs.js` and
  `stubTmux` in `test/control-edges.test.js` do).
- **`notify` is red with no tracking issue open**: the alert step itself
  failed before creating one — usually `gh api` erroring under `set -e`
  (network blip, secondary rate limit). The run is red either way, so the
  signal is not lost; the log names the `gh` error, and the next nightly
  retries the alert.

A run cancelled mid-flight (a manual dispatch shares the nightly's
concurrency group) may measure only part of the tree; the `notify` job
detects the cancelled jobs and stays quiet, and the next nightly re-measures.

## Re-dispatch

```sh
gh workflow run mutation.yml --ref main
```

Re-dispatching is safe: the workflow is advisory and never gates a merge,
and the concurrency group cancels any in-flight run on the same ref.
Shards take 40-95 minutes each, so expect the run to take up to about 95
minutes; a re-dispatch that still comes short comments on the same tracking
issue instead of opening a new one.

## Read the report

Each shard's job summary (`## Mutation report (advisory) — <file>`) states
whether it measured and the killed/survived counts. `gh run view <run-id>`
links every shard job; the `mutation-report-<run-id>-<index>` artifacts
(14-day retention) carry the full Stryker JSON.

## After

- The next nightly (or the re-dispatch) opens no new issue, the run is
  green, and every shard summary says `Measured.`
- Close the tracking issue by hand, noting the cause and the fix. There is
  deliberately no auto-close job on a green run, unlike the publish/FOSSA
  alerts: a person confirms recovery before the issue closes.
