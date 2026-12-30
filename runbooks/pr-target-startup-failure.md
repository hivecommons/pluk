# Runbook: a `pull_request_target` workflow ends in `startup_failure`

Four workflows trigger on `pull_request_target`: `pr-verifier.yml`,
`greetings.yml`, `ai-fix.yml` and `copilot-automation.yml`. When one of them
concludes **Startup failure**, no job in the workflow has run.

The daily `PR-target startup watch` workflow detects this automatically
(#840): when a `pull_request_target` run ends in `startup_failure`, it opens
(or comments on) a `pull_request_target runs are failing to start` issue and
closes it once a run starts again. This runbook is the triage for the block
itself; the watch's own failures are
[pr-target-watch-failure.md](pr-target-watch-failure.md).

## Triage

```sh
gh run list --workflow pr-verifier.yml --limit 5
gh run view <run-id>
```

A startup failure has no jobs and no log. The reason is in the run's
annotations, which `gh run view` prints under the summary:

```
GitHub restricts `pull_request_target` on public repositories by default.
To allow the event trigger, configure an Actions policy.
```

The same run object also reports an empty `referenced_workflows` array, which
is how a run that never resolved its reusable workflow looks:

```sh
gh api repos/hivecommons/pluk/actions/runs/<run-id> --jq .referenced_workflows
```

Two things make this failure easy to misread:

- The `issues` trigger of the same workflow file keeps working, so
  `greetings.yml` and `ai-fix.yml` still show green or skipped runs. Only the
  `pull_request_target` event is blocked. `pr-verifier.yml` and
  `copilot-automation.yml` have no `issues` trigger, so every automatic run of
  theirs is a startup failure; only a manual `workflow_dispatch` run of
  `copilot-automation.yml` still starts.
- A startup failure creates no check run at all, so required-status and Tide
  gating see a missing status rather than a red one.

## Cause

GitHub's default Actions event policy blocks `pull_request_target` in public
repositories. It was enforced on 2026-12-02; before that date the same
workflows ran. The block is per repository and per event, not per workflow
file: any workflow that uses `pull_request_target` stops starting until the
repository has an Actions policy that allows the event.

This is not a defect in the caller files or in the `hivecommons/infra` pin. Do
not "fix" it by switching the workflows to `pull_request`: those jobs post
checks and need write tokens that fork pull requests do not get, which is why
they use `pull_request_target` in the first place. What fork events must not
get are the repository's *named* secrets — see the next section.

## Secrets these workflows may forward

No workflow in this repository may use `secrets: inherit` (#814, #847).
`pull_request_target` runs the base-branch workflow file with repository-
secret access for any GitHub user who can open or edit a pull request, and
`inherit` would forward every named secret configured on the repository —
present or future — to the called reusable workflow on those untrusted
events. The same forwarding from any other trigger hands the same full
secret set to the called reusable and widens silently with every secret
added to the repository, so #847 dropped it from the remaining callers
(`add-help-wanted.yml`, `feedback.yml`, `scorecard.yml`, `stale.yml`,
`label-helper.yml`; `label-helper.yml` and `add-help-wanted.yml` fire on
comment events, although #853 now admits only OWNER/MEMBER/COLLABORATOR
commenters). None is needed:

- The pinned `hivecommons/infra` reusables that `pr-verifier.yml` and
  `greetings.yml` call declare no `on.workflow_call.secrets` at all and read
  only the automatically generated `GITHUB_TOKEN` (GHCR login and the
  verifier's API token; the greeting comments), which is available inside a
  called workflow without any secrets passing — its permissions can only be
  maintained or reduced through a workflow chain, and are set by the
  caller's `permissions:` blocks. A named secret cannot even be passed to
  them: passing a secret a called workflow does not declare is a validation
  error. The same holds for the reusables the five #847 callers pin.
- `ai-fix.yml` and `copilot-automation.yml` call reusables that declare a
  `token` secret, and forward only that:
  `secrets: token: ${{ secrets.GITHUB_TOKEN }}`.

`test/pr-target-secrets.test.js` fails the suite if any workflow in
`.github/workflows/` regresses to `secrets: inherit`, so the constraint
survives future edits; a named secret that a reusable genuinely declares is
passed by name instead.

## Fix (repository admin)

Allow the event with a repository Actions policy, scoped to the workflow files
that need it. The event rule is an allowlist, so it must also list the other
events those files trigger on, or their `issues` and `workflow_dispatch` runs
stop too.

```sh
cat > /tmp/pluk-pr-target-policy.json <<'JSON'
{
  "name": "Allow pull_request_target for PR automation workflows",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [
        ".github/workflows/pr-verifier.yml",
        ".github/workflows/greetings.yml",
        ".github/workflows/ai-fix.yml",
        ".github/workflows/copilot-automation.yml"
      ],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": ["pull_request_target", "issues", "workflow_dispatch"]
      }
    }
  ]
}
JSON

gh api -X POST repos/hivecommons/pluk/actions/policies --input /tmp/pluk-pr-target-policy.json
```

The same policy can be created in the web UI under **Settings > Actions >
Policies**, which is a separate page from **Settings > Actions > General**.

Check what is already configured, including policies inherited from the
organization:

```sh
gh api "repos/hivecommons/pluk/actions/policies?has_parents=true"
```

If an organization policy blocks the event, a repository policy cannot
override it; the organization owner has to allow `pull_request_target` first.

## Verification

A startup failure cannot be re-run (`gh run rerun` returns 403), so verify
with a new event:

1. Push a commit to any open pull request, or open a new one.
2. `gh run list --workflow pr-verifier.yml --limit 1` should show the run in
   progress rather than `startup_failure`.
3. `gh api repos/hivecommons/pluk/actions/runs/<run-id> --jq .referenced_workflows`
   should now list the `hivecommons/infra` workflow at the pinned SHA.

## Rollback

```sh
gh api repos/hivecommons/pluk/actions/policies --jq '.policies[] | "\(.id) \(.name)"'
gh api -X DELETE repos/hivecommons/pluk/actions/policies/<policy-id>
```
