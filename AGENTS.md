# Agent instructions for pluk

These rules apply to every AI agent (Copilot coding agent, Claude Code, Codex,
hive agents, …) working in this repository — including the ones this repo
itself dispatches through [`.github/workflows/ai-fix.yml`](.github/workflows/ai-fix.yml)
and [`.github/workflows/copilot-automation.yml`](.github/workflows/copilot-automation.yml).
Human contributor guidance lives in [CONTRIBUTING.md](CONTRIBUTING.md); where
the two differ for agents, this file wins.

## Testing: prefer CI, and never run the suite from an agent pane

- The Test workflow runs the full matrix on every pull request; it is the
  verdict. Commit, push, open the PR and read `gh pr checks <n>` plus the
  failing job log instead of reproducing a failure locally first.
- **Do not run `npm test` (or `node scripts/run-tests.mjs`) from inside an
  agent pane or an agent-managed tmux session.** The suite spawns and manages
  real processes and tmux sessions — `test/tmux-contract.test.js` runs against
  a real tmux server and the attach/watch/send suites drive child processes —
  which can destabilize or kill the session your own agent is running in.
  [CONTRIBUTING.md](CONTRIBUTING.md#local-development) documents this workflow
  for humans in a plain shell.
- If a scoped local check is unavoidable, run one test file after a build
  (`npm run build && node --test test/<file>.test.js`) from a plain shell, and
  still let CI decide.

## Conventions that fail CI when missed

- **Changelog fragment before you open the PR.** A user-visible change needs
  `changelog.d/<category>-<slug>.md`, where `<category>` is one of `added`,
  `changed`, `deprecated`, `removed`, `fixed` or `security` and `<slug>` is
  lowercase `[a-z0-9-]`; the body is a markdown bullet list (`- ...`).
  `test/changelog-fragments.test.js` fails `npm test` on a misnamed, empty or
  non-bullet fragment, so a missing one costs a full CI round.
- **DCO sign-off on every commit:** `git commit -s`. The
  [DCO workflow](.github/workflows/copilot-dco.yml) fails PRs whose commits
  lack a `Signed-off-by:` trailer.
- **Pattern fixes are dual-file.** A change to a CLI's patterns must edit both
  `patterns/<cli>.patterns` and that CLI's inline constant in `src/patterns.ts`;
  the two must stay identical. The test "inline builtin patterns match the
  bundled pattern files field-for-field" in `test/patterns.test.js` fails if
  they differ — an agent that finds only one of the two files burns a CI round.
  A brand-new CLI touches more files still; see the table in
  [CONTRIBUTING.md](CONTRIBUTING.md#adding-a-new-cli), which
  `test/cli-support-matrix.test.js` keeps in step.

## Working style

- Keep changes surgical; one concern per PR. Do not commit generated `dist/`
  output. Update README examples when CLI behavior or flags change.
- PR titles follow Conventional Commits, as the recent history does:
  `docs:`, `fix(scope):`, `feat(scope):`, `ci(scope):`, `test(scope):`.
- This file is tone and working style only. Repository facts — local setup,
  the release process, the pattern file format, runbooks — live in
  [CONTRIBUTING.md](CONTRIBUTING.md), [README.md](README.md) and
  [runbooks/](runbooks/README.md); read those for anything this file does not
  cover.
