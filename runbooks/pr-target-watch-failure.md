# Runbook: the daily PR-target startup watch failed

`pr-target-watch.yml` runs every day at 07:15 UTC (schedule) and on manual
dispatch. It lists the repository's `pull_request_target` workflow runs and
opens (or comments on) a `pull_request_target runs are failing to start`
tracking issue when one ended in `startup_failure` within the last two days; the
block itself, and the repository Actions policy that clears it, are
[pr-target-startup-failure.md](pr-target-startup-failure.md). The check is
detection-only: a blocked event keeps the run green.

The scheduled run is triggered by the Actions bot, so GitHub's failure emails
have no recipient — the same rationale the other notify jobs record. Worse,
this workflow is the only detector for the blocked-event condition (#840,
realized as the #531 outage): the runbooks index's symptom for it is the
`pull_request_target runs are failing to start` issue it opens — a failed run
means the detector itself is dark, and a recurrence of the December outage
would again be invisible until someone happened to look. A failed or
cancelled scheduled run therefore opens an issue titled `PR-target startup
watch failed`; any successful run closes the open alert again, so an open
issue always means the daily watch is currently down. A dispatched run does
not open the issue — its failure already emails the human who triggered it.

## Detect

- An open `PR-target startup watch failed` issue, or
- a red entry in the Actions history for `PR-target startup watch`.

## Triage

```sh
gh run list --workflow pr-target-watch.yml --limit 5
gh run view <run-id> --log-failed
```

- **`Detect startup failures on pull_request_target runs` failed**: a `gh
  api` error listing the workflow runs — the step runs under `set -o
  pipefail`, so a transient API failure fails it. Re-dispatch once the cause
  is fixed:
  ```sh
  gh workflow run pr-target-watch.yml --ref main
  ```
  Re-dispatching is safe: the check is read-only apart from the tracking
  issues, and the alert, close, notify and close-alert steps all key on
  stable titles, so a re-run comments on the open tracker instead of
  duplicating it.
- **`Alert that pull_request_target runs are failing to start` or `Close the
  startup-failure alert once runs start again` failed**: the issue write
  failing. Re-dispatch as above.
- **While the watch is down**: nothing opens a `pull_request_target runs are
  failing to start` issue, so sweep the four `pull_request_target` workflows
  by hand the way [pr-target-startup-failure.md](pr-target-startup-failure.md)
  describes (`gh run list --workflow pr-verifier.yml --limit 5`).

## After

- The latest `pr-target-watch.yml` run is green (a manual dispatch counts: it
  closes the alert the same way a scheduled run does).
- The alert issue closed automatically on the first green run (a recovery
  that lands no green run closes it by hand: `gh issue close <n>`). An open
  alert must always mean a live failure.
- If the event was blocked while the watch was down, the next green run opens
  (or comments on) the `pull_request_target runs are failing to start`
  tracker as usual.
