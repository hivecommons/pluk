# Runbook: the weekly release-train check failed

`release-train.yml` runs every Monday 06:30 UTC (schedule) and on manual
dispatch. It measures the unreleased backlog on `main` — days since the latest
`v*` tag and waiting `changelog.d/` fragments — and opens (or comments on) a
`Release train idle:` tracking issue past its thresholds; the release
procedure that clears an idle train is the release roll in
[CONTRIBUTING.md](../CONTRIBUTING.md#releases), with the roll mechanics in
[publish-failure.md](publish-failure.md). The check is detection-only: an idle
train keeps the run green.

The scheduled run is triggered by the Actions bot, so GitHub's failure emails
have no recipient — the same rationale the other notify jobs record. Worse,
this workflow is the only detector for the idle-train condition (#682,
realized as #603), and the runbooks index's symptom for it is the
`Release train idle:` issue it opens: a failed run means the detector itself
is dark, and the repo is back to the pre-#682 state where fragments
accumulate with no signal (#786). A failed or cancelled scheduled run
therefore opens an issue titled `Release train check failed`; any successful
run closes the open alert again, so an open issue always means the weekly
check is currently down. A dispatched run does not open the issue — its
failure already emails the human who triggered it.

## Detect

- An open `Release train check failed` issue, or
- a red entry in the Actions history for `Release train check`.

## Triage

```sh
gh run list --workflow release-train.yml --limit 5
gh run view <run-id> --log-failed
```

- **`Measure the unreleased backlog` failed**: a checkout failure, or the
  `No v* tag exists` guard — the check refuses to guess an age when it cannot
  find a tag. A missing tag means no release has ever been cut from this
  history; land the first release (the release roll in
  [CONTRIBUTING.md](../CONTRIBUTING.md#releases)) and re-dispatch.
- **`Alert that the release train is idle` or `Close the idle tracker once the
  train is healthy` failed**: a `gh` API error or the issue write failing.
  Re-dispatch once the cause is fixed:
  ```sh
  gh workflow run release-train.yml --ref main
  ```
  Re-dispatching is safe: the check is read-only apart from the tracking
  issues, and both searches key on stable title prefixes, so a re-run comments
  on the open tracker instead of duplicating it.
- **While the check is down**: nothing opens a `Release train idle:` issue, so
  measure the backlog by hand — the commands in CONTRIBUTING.md's
  [What is unreleased](../CONTRIBUTING.md#what-is-unreleased) section are the
  check's own measurement without the thresholds.

## After

- The latest `release-train.yml` run is green (a manual dispatch counts: it
  closes the alert the same way a scheduled run does).
- The alert issue closed automatically on the first green run (a recovery
  that lands no green run closes it by hand: `gh issue close <n>`). An open
  alert must always mean a live failure.
- If the train was idle while the check was down, the next green run opens
  (or comments on) the `Release train idle:` tracker as usual.
