# Runbook: the nightly mutation report stopped existing

The `Mutation (advisory)` workflow (`.github/workflows/mutation.yml`) runs
nightly at 05:00 UTC and on manual dispatch. It is deliberately advisory —
no score can fail a run and every Stryker shard is `continue-on-error` — so
a totally broken nightly used to finish green with nothing but `Not measured`
summary lines, and was only ever found by someone looking (#425, #462, #496,
#669). A final `notify` job now fails red and opens (or comments on) an
issue titled `Mutation nightly produced no report` when the run measured
nothing: the `select` job failed, or it selected files but no shard uploaded
a `mutation-report-` artifact.

## Detect

An open issue titled `Mutation nightly produced no report`, a red
`Mutation (advisory)` run, or a nightly whose job summaries contain no
`## Mutation report (advisory)` sections at all.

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
- **Some shards report `Not measured`**: a shard exceeded its 240-minute
  step bound or failed on its own — a per-shard degraded state, not a total
  failure (#662 tracked the original episode and #674 raised the bound and
  added the run-level summary count; the issue is closed). The `notify` job
  deliberately does not alert on it, and this runbook does not apply.
- **`notify` is red with no tracking issue open**: the alert step itself
  failed before creating one — usually `gh api` erroring under `set -e`
  (network blip, secondary rate limit). The run is red either way, so the
  signal is not lost; the log names the `gh` error, and the next nightly
  retries the alert.

A run cancelled mid-flight (a manual dispatch shares the nightly's
concurrency group) also measures nothing; the `notify` job detects the
cancelled jobs and stays quiet, and the next nightly re-measures.

## Re-dispatch

```sh
gh workflow run mutation.yml --ref main
```

Re-dispatching is safe: the workflow is advisory and never gates a merge,
and the concurrency group cancels any in-flight run on the same ref.
Shards take 40-95 minutes each, so expect the run to take up to about 95
minutes; a re-dispatch that still measures nothing comments on the same
tracking issue instead of opening a new one.

## Read the report

Each shard's job summary (`## Mutation report (advisory) — <file>`) states
whether it measured and the killed/survived counts. `gh run view <run-id>`
links every shard job; the `mutation-report-<run-id>-<index>` artifacts
(14-day retention) carry the full Stryker JSON.

## After

- The next nightly (or the re-dispatch) opens no new issue, and every shard
  summary says `Measured.` — per-shard `Not measured` lines may remain; they
  are a per-shard degraded state (see Triage), not part of this alert.
- Close the tracking issue by hand, noting the cause and the fix. There is
  deliberately no auto-close job on a green run, unlike the publish/FOSSA
  alerts: a green nightly can still carry `Not measured` shards, so a person
  confirms recovery before the issue closes.
