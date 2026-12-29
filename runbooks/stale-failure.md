# Runbook: the daily stale bot failed

`stale.yml` runs daily at midnight UTC (schedule) and on manual dispatch. It
delegates to the pinned reusable workflow
`hivecommons/infra/.github/workflows/reusable-stale.yml`, which runs
`actions/stale` over the repository's issues: an issue with no activity and no
assignee is marked `lifecycle/stale` after 90 days and closed 90 days later
unless it carries an exempt label (`lifecycle/frozen` among them, #688). PRs
are not staled.

The scheduled run is triggered by the Actions bot, so GitHub's failure emails
have no recipient — the same rationale the other notify jobs record. The job
only delegates to the pinned reusable workflow, so what breaks is usually
outside this file: the pin, the reusable workflow in `hivecommons/infra`, or
the `issues: write` permission. A dead stale bot also changes alert hygiene
silently (#688, #789): every failure alert in this repository opens with
`lifecycle/frozen` assuming a running sweeper that respects the exemption, and
inactive issues simply stop being marked and closed while nothing detects it
(#809). A failed or cancelled scheduled run therefore opens an issue titled
`Stale bot failed` (commenting on the open one instead of duplicating it, per
the publish/fossa convention); any successful run closes the open alert again,
so an open issue always means the sweeper is currently down. A dispatched run
does not open the issue — its failure already emails the human who triggered
it.

## Detect

- An open `Stale bot failed` issue, or
- a red entry in the Actions history for `Stale Issues`, or
- open issues with no activity for well over 90 days that carry no
  `lifecycle/stale` label: the `actions/stale` step inside the pinned reusable
  workflow is `continue-on-error`, so a failure it swallows (for example a
  revoked `issues: write` returning 403s) leaves the run green — accumulating
  unstaled issues is the symptom that survives even a green run.

## Triage

```sh
gh run list --workflow stale.yml --limit 5
gh run view <run-id> --log-failed
```

- **The run is red at the `stale` job with no step logs (a startup
  failure)**: the pinned reusable workflow call itself broke — the SHA
  `1416d68a1fd5bd475b96c8ddfcffc8539bfa6b08` no longer resolves in
  `hivecommons/infra` (the commit or file was removed), or the reusable
  workflow fails to parse. Bump the pin in `stale.yml` to a live
  `hivecommons/infra` ref (fixing the root cause there), then re-dispatch:
  ```sh
  gh workflow run stale.yml --ref main
  ```
- **The `stale` job's step failed but the run is green**: check the step's
  logs for API errors. A 403 on issue writes means the `issues: write`
  permission this workflow (and the reusable workflow's job) declares was
  revoked — restore it in `stale.yml` or the repository default, then
  re-dispatch. `continue-on-error` swallowed the failure, so only the
  accumulating-unstaled-issues symptom (above) or the step log shows it.
- **A runner or infrastructure failure**: re-dispatch once the cause is
  fixed. Re-dispatching is safe — the sweeper is idempotent, and a re-run
  re-marks and re-closes against the same thresholds without duplicating
  anything.
- **While the bot is down**: nothing marks or closes inactive issues. Sweep
  candidates by hand — unassigned issues idle past the 90-day threshold:
  ```sh
  gh issue list --repo hivecommons/pluk --state open --json number,title,updatedAt,assignees \
    --jq '.[] | select((.assignees | length) == 0 and (now - (.updatedAt | fromdateiso8601)) > 90*86400) | "\(.number)\t\(.title)"'
  ```
  Then skip any carrying one of the sweeper's exempt labels (`security`,
  `bug`, `enhancement`, `good first issue`, `help wanted`, `hacktober-fest`,
  `lifecycle/frozen`, `stale-exempt`) — the sweep is only a candidate list;
  the bot's own exemptions decide what it would have marked.

## After

- The latest `stale.yml` run is green (a manual dispatch counts: it closes
  the alert the same way a scheduled run does).
- The alert issue closed automatically on the first green run (a recovery
  that lands no green run closes it by hand: `gh issue close <n>`). An open
  alert must always mean a live failure.
- Issues idle past the thresholds carry `lifecycle/stale` again within a day
  of the sweeper running.
