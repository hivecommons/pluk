# Runbook: a `pull_request_target` workflow ends in `startup_failure`

Four workflows trigger on `pull_request_target`: `pr-verifier.yml`,
`greetings.yml`, `ai-fix.yml` and `copilot-automation.yml`. When one of them
concludes **Startup failure**, no job in the workflow has run.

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
checks and need write tokens and secrets that fork pull requests do not get,
which is why they use `pull_request_target` in the first place.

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
