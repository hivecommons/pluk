# Runbooks

Start here when something is wrong with a pluk release or a monitored session.

| Symptom | Runbook |
| --- | --- |
| `auto-release.yml` failed to tag or dispatch, or a publish run failed in `verify-tag`, `publish`, `verify-registry`, or `release` | [publish-failure.md](publish-failure.md) |
| A scheduled `release-train.yml` run opens or comments on a `Release train idle:` issue — no release since the latest `v*` tag while `changelog.d/` fragments accumulate on `main` | [publish-failure.md](publish-failure.md) (roll mechanics); the routine procedure is the release roll in CONTRIBUTING.md's "Releases" section |
| A scheduled `release-train.yml` run failed, or a `Release train check failed` issue is open — the idle-train detector itself is down, so no `Release train idle:` issue can appear | [release-train-check-failure.md](release-train-check-failure.md) |
| A published version is broken and must be withdrawn or superseded | [release-rollback.md](release-rollback.md) |
| `pluk subscribe` / `pluk watch` goes quiet for a session that should be active | [session-monitoring-failure.md](session-monitoring-failure.md) |
| Events stopped matching after an agent CLI upgrade (a bundled pattern set drifted) | [session-monitoring-failure.md](session-monitoring-failure.md#bundled-pattern-set-drifted) |
| `pluk attach` fails, or the session is not captured / the rationguard watcher is missing | [attach-failure.md](attach-failure.md) |
| `pluk open` hangs or times out on a session without tmux (`session "<session>": session control timed out` or `cannot attach: session control timed out`) | [open-failure.md](open-failure.md) |
| pluk reports `Refusing to use ...` (run dir or log ownership/symlink) or `Unsafe session name` | [run-dir-refused.md](run-dir-refused.md) |
| The run dir grows without bound in session count; `pluk sessions` is slow or lists long-dead sessions | [run-dir-growth.md](run-dir-growth.md) |
| `pluk send` fails, or injected text / rebuttals never reach the agent | [send-failure.md](send-failure.md) |
| The `Test` workflow failed on `main`, leaving every PR to test against a broken commit | [test-failure.md](test-failure.md) |
| The weekly `OpenSSF Scorecard` run failed, or the Code scanning tab's last analysis is going stale | [scorecard-failure.md](scorecard-failure.md) |
| A `pull_request_target` workflow (`pr-verifier`, `greetings`, `ai-fix`, `copilot-automation`) ends in `startup_failure` with no jobs, or a `pull_request_target runs are failing to start` issue is open | [pr-target-startup-failure.md](pr-target-startup-failure.md) |
| The daily `PR-target startup watch` run failed, or a `PR-target startup watch failed` issue is open — the startup-failure detector itself is down, so a blocked `pull_request_target` event has no signal again | [pr-target-watch-failure.md](pr-target-watch-failure.md) |
| The FOSSA license scan failed red, or opened its `FOSSA license scanning is not configured` tracking issue | [fossa-failure.md](fossa-failure.md) |
| The nightly mutation run measured nothing or only part of `src/`, or a `Mutation nightly produced no report` / `incomplete report` issue is open | [mutation-nightly-failure.md](mutation-nightly-failure.md) |
| The daily `Stale Issues` run failed, or a `Stale bot failed` issue is open — the stale sweeper is down, so inactive issues stop being marked `lifecycle/stale` and closed | [stale-failure.md](stale-failure.md) |
| After any incident that reached users | [postmortem-template.md](postmortem-template.md) |
