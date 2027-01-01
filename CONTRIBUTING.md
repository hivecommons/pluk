# Contributing to pluk

Thanks for helping improve pluk. This project follows the same lightweight contribution expectations as other hivecommons tools.

If you are an AI coding agent working in this repository, also read [AGENTS.md](AGENTS.md) — where the two differ for agents, that file wins.

See [ROADMAP.md](ROADMAP.md) for what has shipped, what is planned next and what is out of scope for now.

## Finding something to work on

- Browse [`good first issue`](https://github.com/hivecommons/pluk/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) for small, well-scoped tasks, or [`help wanted`](https://github.com/hivecommons/pluk/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) for work maintainers would welcome help with.
- pluk misclassified an agent CLI's output, or you want a new CLI supported? Use the [pattern request form](https://github.com/hivecommons/pluk/issues/new?template=pattern_request.yml) (`.github/ISSUE_TEMPLATE/pattern_request.yml`), or send the fix yourself by following [Adding or fixing a pattern set](#adding-or-fixing-a-pattern-set).
- Found a bug? Use the [bug report form](https://github.com/hivecommons/pluk/issues/new?template=bug_report.yml) (`.github/ISSUE_TEMPLATE/bug_report.yml`).
- Have an idea for a new feature? Use the [feature request form](https://github.com/hivecommons/pluk/issues/new?template=feature_request.yml) (`.github/ISSUE_TEMPLATE/feature_request.yml`).
- Ask setup and contributor questions on [Discord](https://hivecommons.dev/discord).
- Meet the maintainers at the biweekly [Hive Commons community meeting](https://docs.hivecommons.dev/docs/community/meetings).

## Local development

Requirements:

- Linux or macOS (the platforms in the CI matrix); native Windows is not supported, and WSL is untested
- Node.js 22 or newer (the floor declared in `package.json` `engines.node` and the oldest major in the CI matrix)
- npm
- tmux, if you are manually exercising `pluk attach`, `pluk watch --capture`, or `pluk send`

Set up and validate the project:

```sh
npm ci
npm run build
npm test
```

`npm test` runs the TypeScript build first and then the Node test suite (via `scripts/run-tests.mjs`). Run it before opening a pull request.

On Node 22 or newer, `npm test` also enforces the project coverage thresholds (lines 99, branches 96, functions 98) over `dist/` and `scripts/`, exactly as CI does; `npm run test:coverage` is an explicit alias for the same check.

The tests are plain `node:test` files in `test/` that import the built output from `dist/`, so iterating on one file does not require the whole `npm test` (rebuild, every test file, coverage gate). After a build, run just the file you are working on:

```sh
npm run build && node --test test/patterns-semantics.test.js
```

`node --test` accepts multiple files, so a subset works the same way. To run the whole suite without the coverage thresholds, use `node scripts/run-tests.mjs --no-coverage` — the same escape hatch the mutation run uses so a result is decided by assertions, not a coverage dip. Run plain `npm test` before opening a PR; it is the exact build + full suite + coverage gate that CI runs.

### Control-socket contract

`node --test test/control-contract.test.js` (after `npm run build`) checks the control-socket protocol pluk uses for libghostty sessions. By default it runs against the stand-in `test/helpers/fake-crux-session.js`. Set `PLUK_CRUX_SESSION_BIN` to a real `crux-session` binary to check against that instead. For a plain `go build ./cmd/crux-session` (no libghostty), also set `PLUK_CONTRACT_BACKEND=tmux`, which needs tmux installed. CI does this on the `test (ubuntu-latest, 24)` leg with a pinned crux ref (see the [Test workflow](.github/workflows/test.yml)).

### Mutation testing

`npm run test:mutation` (`stryker run`, configured by `stryker.config.json`) runs the mutation suite locally. Two things to know before you start it:

- **A local run is unsharded.** It mutates all of `src/**/*.ts` in one process with `coverageAnalysis: "off"`, so the whole test suite replays per mutant. The nightly [Mutation workflow](.github/workflows/mutation.yml) shards per source file for exactly this reason, and its shards take 40-95 minutes each — expect a full local run to cost roughly the shards' combined time (hours), not one shard's. To measure only what you touched, pass the same flag the workflow uses, e.g. `npx stryker run --mutate src/patterns.ts` (a `file:start-end` line range also works, as with the `mutation-shard-cut` shards).
- **The score is advisory, not a gate.** `thresholds.break` is null (`high` 80, `low` 60), so no score fails the run — the same posture as the nightly workflow. The clear-text reporter prints the score table to the terminal; the JSON report lands in `reports/mutation/mutation.json` (`reports/` is gitignored).

Local runs are incremental: results are cached in `reports/stryker-incremental.json` and the next run re-measures only mutants whose code changed, which makes a scoped re-run after an edit much cheaper. The nightly workflow passes `--force` to bypass the cache and measure fresh; a local run without it reuses the cache.

### Running the locally built CLI

`npm run build` compiles `src/` to `dist/`, and the `pluk` command is `dist/cli.js` (see `bin` in `package.json`). `npm test` covers unit behavior, but to exercise your build against a real tmux session — rather than the released package a global `npm install -g @hivecommons/pluk` gives you — use one of these:

- **Any subcommand, one-off:** run the built entry point directly from the checkout root after `npm run build`, for example `node dist/cli.js watch <session> --cli=<cli> --patterns-dir=<dir>` (also `send`, `sessions`, `patterns`, `classify`). This always runs your `dist/`, never a global install, and is all pattern-set iteration needs (see [Fixing an existing pattern set](#fixing-an-existing-pattern-set)).
- **`pluk attach`, end to end:** `attach` is the one command that resolves a *second* pluk binary for its pipe-pane watcher: a `pluk` already on `PATH` wins, and the `npx` fallback is pinned to the version in `package.json`, which fetches the released tarball from the registry — not your build (`src/attach.ts` `resolvePlukBin`, `src/version.ts`). A globally installed release therefore silently monitors the session instead of your checkout. Link the checkout so `pluk` on `PATH` is your build:

```sh
npm link                          # exposes the checkout's dist/cli.js as `pluk`
pluk attach my-agent --cli=claude # attach and pipe-pane both run your build
npm rm -g @hivecommons/pluk       # when done; reinstall the release if you need it
```

## Making changes

- Keep changes focused and add tests for behavior changes.
- Prefer small helpers that can be unit-tested without requiring a live tmux session.
- Do not commit generated `dist/` output unless a maintainer explicitly asks for it.
- Update README examples when CLI behavior or flags change.
- For user-visible changes, add a fragment to `changelog.d/` named `<category>-<slug>.md`, where `<category>` is one of `added`, `changed`, `deprecated`, `removed`, `fixed` or `security` and `<slug>` is lowercase `[a-z0-9-]` (for example `fixed-<slug>.md`). The body is a markdown bullet list (`- ...`) — `test/changelog-fragments.test.js` fails `npm test` on a misnamed, empty or non-bullet fragment.

## CI checks and branch protection

The [Test workflow](.github/workflows/test.yml) runs on every pull request as a matrix over `os` × `node-version`, and each leg reports one check run named by the matrix job's explicit `name:` line, `test (<os>, <node-version>)`:

- `test (ubuntu-latest, 22)`
- `test (ubuntu-latest, 24)`
- `test (ubuntu-latest, 26)`
- `test (macos-latest, 24)`

Branch protection on `main` requires these checks **by name**, and the names interpolate the matrix values into the job's `name:` line. The job pins its names explicitly — the template reproduces byte-for-byte what GitHub would otherwise derive from the job id plus the matrix values, so pinning it changed nothing when it was introduced, but renaming the job can no longer rename the checks. Any change to the matrix — a new `os` or `node-version` value, a renamed runner label, a new axis — or to the `name:` template renames the checks while branch protection keeps requiring the old names, so every PR reports *merge blocked* even with all legs green and only merges that bypass the gate can land. That is exactly what adding the `os` axis in #555 did on 2026-12-21; see #619.

If your PR changes the Test workflow matrix or its `name:` template:

1. Update the check-name list above to the new legs. `test/required-checks.test.js` fails `npm test` if this list drifts from the matrix, or if the `name:` template stops reproducing the names, so the rename cannot land silently.
2. List the new check names in the PR body and have a repository admin update the required status checks of the `main` branch protection rule (repository Settings → Branches → the `main` rule) to match, in the same change. Branch protection is repository settings, so it cannot travel with the PR — call the admin step out in the PR body so it is not forgotten.
3. Do not work around a mismatch by unrequiring the checks or merging with a bypass. The required matrix is the only pre-merge gate that runs every leg: `auto-release.yml` tags and dispatches `publish.yml` on every push to `main`, and `publish.yml` re-tests a single leg only (Node 22, ubuntu-latest), so a regression visible only on Node 24/26 or macOS would otherwise ship to npm as `latest`.

The [Mutation workflow](.github/workflows/mutation.yml) is deliberately **not** part of that gate. It is advisory (`stryker` `thresholds.break` is null, and every Stryker job is `continue-on-error`) and runs only on a nightly schedule and on manual dispatch. Its shards take 40-95 minutes — a source file too large for one runner window carries a `mutation-shard-cut` comment and runs as one shard per cut (`src/attach.ts` and `src/subscriber.ts` do today; `src/cli.ts` stopped needing one when #725 split it into four smaller modules) — which is runner cost a report-only check should not add to every PR, and its `summary` job ends every run with a count of how many shards were measured (#662), while its `notify` job turns the run red and opens a tracking issue whenever the nightly comes short of a full report — nothing measured at all (`Mutation nightly produced no report`, #669) or only part of the selected tree (`Mutation nightly produced an incomplete report`, #752) — so a green nightly always means every selected shard reported (see `runbooks/mutation-nightly-failure.md`); until kubestellar/infra#166 marked the `mutation (...)` contexts optional org-wide, Tide also counted them as required for this repo and the pull-request run held merge admission for up to an hour, but that gate is fixed on the Prow side and is not the reason the trigger stays off. Do not add a `pull_request` trigger back: `test/mutation-workflow.test.js` fails `npm test` if one appears.

## Adding or fixing a pattern set

Pattern sets are the easiest way to start contributing to pluk. To report a misclassification or ask for a new CLI without writing the patterns yourself, use the [pattern request form](https://github.com/hivecommons/pluk/issues/new?template=pattern_request.yml).

### Fixing an existing pattern set

1. Copy `patterns/<cli>.patterns` into a scratch directory and change it there. Pipe real terminal output through `pluk watch <session> --cli=<cli> --patterns-dir=<dir>` until it produces the events you expect — from a checkout, run it as `node dist/cli.js watch …` so it exercises your local build, not the globally installed release (see [Running the locally built CLI](#running-the-locally-built-cli)). See [Pattern File Format](README.md#pattern-file-format) for the keys.
2. Copy the change into `patterns/<cli>.patterns` **and** into that CLI's inline constant in `src/patterns.ts`. Both must stay identical. The test "inline builtin patterns match the bundled pattern files field-for-field" in `test/patterns.test.js` fails if they differ.
3. Add a test in `test/patterns-semantics.test.js` that feeds the real terminal lines to the classifier and asserts which event comes out. When the CLI changed its output, save the new captures (with tokens and private data removed) under `test/fixtures/<cli>/` and record the CLI version they came from in the pattern file's header comment, as `bob` does. While iterating, `npm run build && node --test test/patterns-semantics.test.js` runs just that file instead of the whole suite (see [Local development](#local-development)).

### Adding a new CLI

Several files must agree on which CLIs pluk supports, and `test/cli-support-matrix.test.js` checks that they do. A new CLI touches all of them:

|                                  File |                                                                                                                                                                                                                    Change |
|--------------------------------------:|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------:|
|             `patterns/<cli>.patterns` |                                                                                                                                            The bundled pattern set. It needs at least `IDLE_PATTERN` and `ERROR_PATTERN`. |
|                     `src/patterns.ts` |                                                                                                          Add a `<CLI>_PATTERNS` constant with the same content as the bundled file and register it in `BUILTIN_PATTERNS`. |
|                       `src/attach.ts` |                                                                                                         Add the launch command to `CLI_COMMANDS`. If the CLI has a permission-skip flag, add it to `DANGEROUS_FLAGS` too. |
|                        `package.json` |                                                                                                                                          Add the CLI name to `keywords` so npm search can find pluk by every bundled CLI. |
|                           `README.md` | Add the name to the `--cli=` row of the Attach Flags table, the **Supported CLIs** list and the `Built-in event-classification pattern files exist for:` sentence. Add any permission-skip flag to the `--dangerous` row. |
|                          `ROADMAP.md` |                                                                                                                                        Add the name to the `- Built-in pattern sets for` line under **Recently shipped**. |
|     `test/patterns-semantics.test.js` |                                                                                                                                                Add tests showing that real output from the CLI produces the right events. |
| `changelog.d/added-<cli>-patterns.md` |                                                                                                                                                                                                 Add a changelog fragment. |

PR #225, which added `omp`, is a complete worked example.

## Pull requests

1. Branch from `main`.
2. Make the change with tests or documentation updates as appropriate.
3. Run `npm test` locally (see [Local development](#local-development) for running a single test file while iterating).
4. Open a PR that explains the user-visible change and links any issue it fixes.

## Releases

Releases are cut from `main` by hand and published by automation. One PR — the *release roll* — folds the accumulated `changelog.d/` fragments into `CHANGELOG.md` and bumps `package.json`; once it merges, tagging and publishing need no further human steps.

### What is unreleased

Between releases, user-visible changes land as `changelog.d/` fragments (see [Making changes](#making-changes)). Unrolled fragments accumulating in `changelog.d/` is normal — they are changes that have merged but not yet shipped. To see what the next release would carry:

```sh
git fetch --tags
git log --oneline $(git describe --tags --abbrev=0)..HEAD   # merged, unreleased commits
ls changelog.d/
```

### The release roll

1. Pick the next version `X.Y.Z`. While the project is `0.x`, user-visible changes have shipped as minor bumps (`0.12.0` → `0.13.0`).
2. Add a `## X.Y.Z - YYYY-MM-DD` section to the top of `CHANGELOG.md`, just under the `# Changelog` heading, with Keep-a-Changelog subheadings (`### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security`) as the content requires.
3. Move each fragment's bullets from `changelog.d/<category>-<slug>.md` under the subheading its filename prefix names (`fixed-…` → `### Fixed`, and so on), editing them to read as one section, and **delete every fragment file you rolled**. A fragment left behind after its bullets were rolled ships the same change twice — again in the next version's section. Fragments that merge while the roll PR is open can be rolled too (re-check `changelog.d/` just before merging) or left to ride the next version.
4. **Update the rollback runbook:** if the release adds CLI commands or flags that the previous release rejects (non-zero exit), add downgrade-compatibility rows for them to [runbooks/release-rollback.md](runbooks/release-rollback.md) so operators rolling back to the previous version know which callers to update before downgrading.
5. Bump `"version"` in `package.json` to `X.Y.Z` and keep `package-lock.json` in step: it carries the version twice (the lock root and `packages[""]`), and the 0.13.0 roll (741deff) bumped all three fields. Running `npm install` (or `npm version X.Y.Z`) after editing `package.json` updates the lock for you.
6. **Consumers to notify:** when the release changes send or attach behavior, open an issue in every repository that bundles `@hivecommons/pluk` as an npm dependency — currently [rationguard](https://github.com/hivecommons/rationguard) — naming the release and the behavior change, so the consumer can bump its dependency and retest. Update this list when a repository starts or stops bundling pluk. One such dependency is already on the books: rationguard delivers rebuttals with its own bundled `pluk-send`, so rebuttals to a session on the libghostty backend keep failing (`Rebuttal delivery failed`) until a rationguard release bundles a pluk that knows the control-socket path — the release that first carries that change must be named in the rationguard issue.
7. Open one PR carrying the roll and the bump (past rolls used titles like `chore(release): prepare 0.13.0`, e.g. #605). It passes the normal Test matrix like any other PR; the release gates described below run only after the merge.

### What happens on merge

On the push to `main`, [`auto-release.yml`](.github/workflows/auto-release.yml) checks that the tag `vX.Y.Z` does not already exist and that `CHANGELOG.md` has a non-empty `## X.Y.Z` section, then tags the merge commit and dispatches [`publish.yml`](.github/workflows/publish.yml) on the tag. `publish.yml` verifies the tag matches `package.json` and is reachable from `main`, re-runs the test suite (a single leg: Node 22 on ubuntu-latest — the full matrix is the PR gate, see [CI checks and branch protection](#ci-checks-and-branch-protection)), smoke-tests the packed tarball in a scratch project, publishes to npm via Trusted Publishing (there is no `NPM_TOKEN`), and creates the GitHub release with the `## X.Y.Z` section as its notes.

Confirm the ship with:

```sh
npm view @hivecommons/pluk@latest version
```

### When it stalls

A version bump **without** a rolled, non-empty `## X.Y.Z` section does not fail anything: `auto-release.yml` skips tagging, finishes green, and opens a `Release stalled: vX.Y.Z has no CHANGELOG section` issue (#611) — the release train then waits silently until the roll lands on `main` (the next push to `main` tags and dispatches). An already-existing `vX.Y.Z` tag also finishes green without publishing. Any failure in the version check, tagging, publish or release steps opens a `Release pipeline failed` issue instead. Both are triaged in [runbooks/publish-failure.md](runbooks/publish-failure.md); withdrawing a version that already reached npm is [runbooks/release-rollback.md](runbooks/release-rollback.md).

## Operations

To cut a release, see [Releases](#releases). For failed publishes, bad releases, or silent monitored sessions, see the [runbooks](runbooks/README.md).

## Developer Certificate of Origin

All commits must be signed off to certify the [Developer Certificate of Origin](https://developercertificate.org/):

```sh
git commit -s -m "your message"
```

This adds a `Signed-off-by:` trailer. PRs with unsigned commits will fail DCO checks.
