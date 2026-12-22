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

- **`select` failed**: the file-selection step errored — for example more
  than one (or zero) `mutation-shard-cut` comment in `src/subscriber.ts`.
  The log names the exact cause; fix it on `main`.
- **No shard produced a report**: open any shard's log. The usual causes are
  `npm ci` failing after a dependency or runner-image change, or Stryker
  exiting non-zero on every shard (a dry-run or config error, as in #425 and
  #496). Fix the cause on `main`, then re-dispatch below.
- **Some shards report `Not measured`**: that is the known degraded state
  where a shard's wall-clock bound is too tight for its mutant count (#662),
  not a total failure. The `notify` job deliberately does not alert on it,
  and this runbook does not apply.

A run cancelled mid-flight (a manual dispatch shares the nightly's
concurrency group) also measures nothing; the `notify` job detects the
cancelled jobs and stays quiet, and the next nightly re-measures.

## Re-dispatch

```sh
gh workflow run mutation.yml --ref main
```

Re-dispatching is safe: the workflow is advisory and never gates a merge,
and the concurrency group cancels any in-flight run on the same ref.
Shards take 40-60 minutes, so expect the run to take about an hour; a
re-dispatch that still measures nothing comments on the same tracking
issue instead of opening a new one.

## Read the report

Each shard's job summary (`## Mutation report (advisory) — <file>`) states
whether it measured and the killed/survived counts. `gh run view <run-id>`
links every shard job; the `mutation-report-<run-id>-<index>` artifacts
(14-day retention) carry the full Stryker JSON.

## After

- The next nightly (or the re-dispatch) opens no new issue, and every shard
  summary says `Measured.` — per-shard `Not measured` lines may remain and
  belong to #662.
- Close the tracking issue, noting the cause and the fix.
