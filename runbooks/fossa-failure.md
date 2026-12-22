# Runbook: the FOSSA license scan failed

`fossa.yml` runs the FOSSA license scan on every push to `main`, every
pull request against `main`, and manual dispatch. One job, five steps
that matter: skip the scan on fork PRs (no secret access there, by
design), alert when the key is missing on a push or manual dispatch,
analyze the revision with FOSSA, close that alert again once a scan
actually runs, and — on pull requests — run the license policy test
against the PR's base revision. Which step went red decides the
recovery. The first two failure modes below have happened: #636 (a
missing key silently skipping green) and #615 (repo-wide PR failures
from a missing base analysis); a policy failure has not occurred yet.

## Detect

A red `FOSSA license scan` check on a pull request or a failed run on
`main`, or an open issue titled `FOSSA license scanning is not
configured`. A green non-PR scan run closes that issue again, so an
open issue means the key is still missing (#677).

## Triage

```sh
gh run list --workflow fossa.yml --limit 5
gh run view <run-id> --log-failed
```

Read which step failed before choosing a path below.

## `Alert when FOSSA_API_KEY is not configured` failed (missing or rotated key)

The `FOSSA_API_KEY` repository secret is unset, so on a push to `main`
or a manual dispatch the run opens (or comments on) the tracking issue
and exits red (#636). License compliance scanning is not running.

The key must be a **push-only token from the CNCF FOSSA organization**,
so the project lands in the CNCF instance rather than a generic FOSSA
account. Restoring the secret is a repository-admin step:

1. Obtain a push-only FOSSA API key for the project from the CNCF FOSSA
   organization's admins.
2. Repository **Settings > Secrets and variables > Actions**: set
   `FOSSA_API_KEY` to the token.
3. Verify: run the workflow by hand
   ```sh
   gh workflow run fossa.yml --ref main
   gh run list --workflow fossa.yml --limit 1
   ```
   The run must show `Run FOSSA scan: success` (not the skip step). Its
   `Close the not-configured alert once a scan runs` step then closes
   the tracking issue automatically, with a comment linking the
   recovering run (#677) — no manual close is needed.

Do not "fix" this by widening the skip: fork PRs skip green because
repository secrets are unavailable there by design, and a missing key
on a push or manual dispatch — the only events the alert step runs on;
pull requests, same-repository ones included, just skip green — is
exactly the silent stop this alert exists to catch.

## `Run FOSSA policy test` failed with "Revision for locator ... was not found"

`fossa analyze` returns as soon as FOSSA accepts the upload; the
revision is then built asynchronously on FOSSA's side. A pull request
whose CI starts inside that window fails `fossa test --diff <base>`
with this error even though the diff is clean (#615). The step already
retries only that error — 10 attempts, 45 seconds apart — which covers
the ~6 minutes observed between a push to `main` and green PR runs.

If it still fails after the retry budget, FOSSA has no completed
analysis for the PR's base revision (for example, the `main` push run
failed before analyzing, or FOSSA dropped the revision). Get a fresh
base analysis, then re-run the failed PR jobs:

```sh
gh workflow run fossa.yml --ref main   # or push any commit to main
gh run list --workflow fossa.yml --limit 1   # wait for "Run FOSSA scan: success"
gh run rerun <pr-run-id> --failed
```

Do not treat this as a policy violation and do not edit the retry
count to paper over a persistently missing base analysis: if a fresh
`main` analysis never turns the PR green, the base revision FOSSA is
holding is stale and the FOSSA-side project state needs a look (see
the policy-failure path below for reading the FOSSA report).

## `Run FOSSA policy test` failed with a policy issue

`fossa test` can exit 0 on a failed policy, so the step treats its
output markers — `A fatal error occurred` or
`Test failed. Number of issues found` — as the verdict. A red step
with either marker in the log means the FOSSA license policy for the
project flagged the PR's dependency diff: a new dependency whose
license the policy disallows, or a license conflict against the
project's own.

This is not an infrastructure failure; retrying cannot fix it.

1. Read the step log above the marker: it names the issue count, and
   the FOSSA report for project `hivecommons/pluk` in the CNCF FOSSA
   organization's instance names the offending dependency and license.
2. Resolve the finding on the PR: drop or replace the dependency, or
   upgrade to a version whose license the policy accepts.
3. If the dependency is required and its license is acceptable to the
   project, ask the CNCF FOSSA organization's policy admins for a
   policy exception — the policy itself is not configured in this
   repository.
4. Push the change; the next PR run re-runs the policy test.

## After

- The latest `main` run of `fossa.yml` shows `Run FOSSA scan: success`.
- The pull request's `FOSSA license scan` check is green.
- The `FOSSA license scanning is not configured` tracking issue (if one
  was opened) is closed — the verification run's close step does this
  automatically, so an open alert must always mean the key is still
  missing (#677).
