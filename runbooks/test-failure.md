# Runbook: the Test workflow failed on main

`test.yml` runs on every push to `main` and every pull request. The test job
is a `fail-fast: false` matrix — three ubuntu legs across the supported Node
majors plus one macOS leg for the darwin-only paths — running `npm ci` and
`npm test` per leg.

A red push to `main` used to leave no durable signal (#685): the release path
does not cover a plain push (`auto-release.yml` exits green with
`release=false` when `package.json`'s version is unchanged, so `publish.yml`,
the workflow that re-tests main's content and alerts on failure, never ran),
so the failure surfaced only as a red Actions entry while every subsequent PR
tested against the broken commit. A failed or cancelled push to `main` now
opens an issue titled `Test workflow failed on main` (commenting on the open
one instead of duplicating it, per the publish/fossa convention, and opening
it with `lifecycle/frozen` so the stale bot leaves a still-live alert alone,
#688); the next green push to `main` closes the open alert again, so an open
issue always means main is currently red. Pull-request runs do neither — they
report both jobs as skipped.

## Detect

- An open `Test workflow failed on main` issue, or
- a red entry in the Actions history for the `Test` workflow on `main`.

## Triage

The alert issue body links the failing run. From there:

```sh
gh run list --workflow test.yml --branch main --limit 5
gh run view <run-id> --log-failed
```

- **All legs red** points at the pushed commit itself (a change that merged
  green on its PR can still break main when it meets a sibling merge) or at
  shared infrastructure (`npm ci` failing on a registry hiccup, a runner
  outage). Reproduce locally before fixing forward:
  ```sh
  npm ci && npm test
  ```
- **One leg red** (most often the macOS leg) points at a platform-specific
  test or a flake. Re-run the failed jobs once:
  ```sh
  gh run rerun <run-id> --failed
  ```
  A run that goes green on the re-run was a flake: file or fix the flaky
  test rather than re-running until green.
- **A PR that was green broke main**: fix forward on `main` — revert the
  offending merge or land the correction — do not close the alert by hand;
  it closes itself on the first green push.

## After

- The latest `Test` run on `main` is green.
- The alert issue closed automatically on the first green push (a recovery
  that lands no green run closes it by hand: `gh issue close <n>`). An open
  alert must always mean a live failure.
