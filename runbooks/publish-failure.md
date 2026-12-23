# Runbook: a release whose tagging or publish pipeline failed

`publish.yml` runs `verify-tag`, then `publish` (npm), then `verify-registry`
(post-publish registry verification) and `release` (the GitHub release) on
every `v*` tag push (and when `auto-release.yml` dispatches it after a
version-bump merge). Which job failed decides the
recovery. For a version that already reached npm and is bad, use
`release-rollback.md` instead.

## Detect

A failed publish or auto-release run, or a version bump with no CHANGELOG section, opens an issue titled `Release pipeline failed: ...` or `Release stalled: ...`. Start triage from that issue's run link. A green recovery closes these issues again (a successful publish run closes the per-version ones, a green auto-release run closes the pipeline-failure one), so an open issue means the failure is still live (#677). These alert issues open with the `lifecycle/frozen` label, which exempts them from the stale bot so an unresolved failure is never auto-closed for inactivity (#688); do not remove the label while the failure is live. A `::warning::could not apply the lifecycle/frozen label` line in the alerting run means the label is missing from the repository: recreate it and add it to the open alert by hand.

## Triage

```sh
gh run list --workflow publish.yml --limit 5
gh run view <run-id> --log-failed
npm view @hivecommons/pluk versions --json
```

Confirm whether the version is on npm before choosing a path below.

## `auto-release.yml` failed (no publish run started)

Check which step failed and whether the tag exists:

```sh
gh run list --workflow auto-release.yml --limit 5
gh run view <run-id> --log-failed
git ls-remote --tags origin refs/tags/vX.Y.Z
```

- **No tag** (the version check or `Create tag` failed): fix the cause, then
  use **Re-run failed jobs** on the run.
- **Tag exists, but `Dispatch publish.yml on the tag` failed**: do not rely on
  re-running `auto-release.yml`. It sees the existing tag, skips the dispatch
  and finishes green without publishing. Dispatch the publish run yourself:
  ```sh
  gh workflow run publish.yml --ref vX.Y.Z
  ```
  Re-dispatching is safe even if the first run is still in flight or already
  published: same-tag runs queue in a concurrency group, and a run whose
  version is already on npm skips `npm publish` with a notice and finishes
  green.

A green run that created no tag for a new version means `CHANGELOG.md` had no
non-empty `## X.Y.Z` section (the run shows a notice). Add the section on
`main`; the next push to `main` tags and dispatches.

## `verify-tag` failed (nothing published)

The tag does not match `package.json`, is not reachable from `main`, or
`CHANGELOG.md` has no non-empty `## <version>` section. Nothing reached npm.

1. Land the missing fix (version bump, changelog roll) on `main` — the routine procedure is documented in [Releases](../CONTRIBUTING.md#releases).
2. Move the tag to the corrected commit:
   ```sh
   git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z
   git tag vX.Y.Z <main-commit> && git push origin vX.Y.Z
   ```

## `publish` failed (version not on npm)

If `npm view @hivecommons/pluk@X.Y.Z version` returns nothing, the failure was
tests, build, smoke-test, or registry/auth. Auth uses npm Trusted Publishing
(OIDC) via the `npm` GitHub Environment — there is no `NPM_TOKEN`; if npm rejects
the publish, check the Trusted Publisher on npmjs.com (org `hivecommons`, repo
`pluk`, workflow `publish.yml`, environment `npm`). Fix the cause, then use
**Re-run failed jobs** on the run. If the fix needs a code change, follow the
`verify-tag` path above to retag.

## `verify-registry` failed (version published but not served)

The publish step succeeded, but the post-publish verification job (#697)
could not confirm what the registry serves: the version did not resolve
(after five attempts spaced 30s apart to allow propagation), the `latest`
dist-tag had not moved to it, or a clean install from the registry did not
run the CLI. The failure issue is open; the run link names the failed check.

1. Confirm what the registry serves by hand:
   ```sh
   npm view @hivecommons/pluk@X.Y.Z version
   npm view @hivecommons/pluk dist-tags --json
   ```
2. If the version does not resolve, or installs but does not run, treat it as
   a bad release and follow `release-rollback.md`.
3. If the failure was slow propagation, use **Re-run failed jobs** on the
   run: every check in the job is safe to re-run against an
   already-published version. A re-dispatch of an older tag also stays green
   here — the `latest` check only runs when the run itself published, so
   `latest` correctly pointing at a newer release is not a failure.

## `publish` succeeded but `release` failed (version on npm)

Do not retag and do not republish; npm versions are immutable. Use
**Re-run failed jobs** on the run: the release step skips creation if the
GitHub release already exists, so re-running is safe. If notes extraction
failed, fix `CHANGELOG.md` on `main` first, then create the release by hand:

```sh
gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file <notes.md>
```

## After

- `npm view @hivecommons/pluk@latest version` matches the intended version.
- `gh release view vX.Y.Z` exists.
- Note the failure and recovery path in the tracking issue or PR.
- Close the tracking issue. A green publish or auto-release run closes its alert automatically (#677); a recovery that lands no such run — for example a stalled version abandoned in favour of a newer bump — closes it by hand (`gh issue close <n>`). An open alert must always mean a live failure.
