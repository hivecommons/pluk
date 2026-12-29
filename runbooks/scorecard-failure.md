# Runbook: the weekly OpenSSF Scorecard run failed

`scorecard.yml` runs every Monday 06:00 UTC (schedule), on pushes to `main`,
and on manual dispatch. It delegates to the pinned reusable workflow
`hivecommons/infra/.github/workflows/reusable-scorecard.yml`, which checks out
the repo, runs the OpenSSF Scorecard analysis, uploads the SARIF report as a
5-day-retention artifact and to the repository's Code scanning tab. It does not
publish results publicly (`publish_results: false`), so there is no Scorecard
badge; the code-scanning tab is the only place results appear.

The scheduled run is triggered by the Actions bot, so GitHub's failure emails
have no recipient. A failed or cancelled scheduled run therefore opens an issue
titled `OpenSSF Scorecard run failed` (commenting on the open one instead of
duplicating it, per the publish/fossa convention, and opening it with
`lifecycle/frozen` so the stale bot leaves a still-live alert alone, #688); any
successful run closes the open alert again, so an open issue means the weekly
scan is currently down.
Push-to-main and dispatched runs do not open the issue — their failures already
email the human who triggered them.

## Detect

- An open `OpenSSF Scorecard run failed` issue, or
- the Code scanning tab's latest analysis is older than ~8 days (the scan is
  weekly), or
- a red entry in the Actions history for `OpenSSF Scorecard`.

## Triage

```sh
gh run list --workflow scorecard.yml --limit 5
gh run view <run-id> --log-failed
```

- **`analysis` failed** (checkout failure, an action pin breakage, a SARIF
  upload failure): re-dispatch once the cause is fixed:
  ```sh
  gh workflow run scorecard.yml --ref main
  ```
  Re-dispatching is safe — the analysis is read-only and re-uploading SARIF
  to code scanning replaces the latest results for that branch. A broken
  action pin lives in the pinned reusable workflow, so fixing it means
  bumping `hivecommons/infra/.github/workflows/reusable-scorecard.yml@<sha>`
  here (and the root cause in `hivecommons/infra`).
- **The run is green but code scanning looks stale**: the upload step failing
  fails the job, so a green run means a fresh upload exists — check the tab's
  filter is on the default branch. A stale tab with no open alert and green
  runs means the schedule itself stopped firing (workflow disabled by
  inactivity or policy); re-enable it from the Actions tab's "Enable
  workflow".
- **Need the SARIF from a failed run**: the artifact is kept for 5 days only:
  ```sh
  gh run download <run-id> -n "SARIF file"
  ```

## After

- The latest `scorecard.yml` run is green.
- Security → Code scanning shows a fresh analysis for the run's commit.
- The alert issue closed automatically on the first green run (a recovery
  that lands no green run closes it by hand: `gh issue close <n>`). An open
  alert must always mean a live failure.
