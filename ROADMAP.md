# Pluk Roadmap

Pluk turns AI-agent terminal output into structured events that downstream
tools can consume. This roadmap describes the direction for the TypeScript
package and its relationship with the wider Hive Commons agent-tooling stack.
For example, a `state_change` event can report that an agent went idle.
Logs use JSONL: one JSON record per line.

## Recently shipped

- TypeScript CLI and library support for attaching tmux sessions, classifying
  output, subscribing to JSONL logs, and sending text back into sessions.
- Built-in pattern sets for Claude, Copilot, Gemini, Goose, Codex, Aider, Oh My Pi (`omp`), and IBM Bob (`bob`).
- Rationguard integration through `pluk attach --rationguard` and stable event
  fields consumed by companion tools.
- A second session backend: sessions hosted by Crux's `crux-session`
  (libghostty) are driven through `<run-dir>/sessions/<session>.sock` by
  `attach --backend=libghostty`, `send`, `sessions`, `clean`, `watch
  --capture` and the new `pluk open`, with tmux remaining the default
  (#642, direction ruled in #656).
- A versioned JSONL event envelope (`v: 1`) with documented compatibility
  rules in the README's [Event Schema](README.md#event-schema) section, and a
  documented version-bump process (README,
  [Schema version bumps](README.md#schema-version-bumps)): bump criteria,
  consumer notification (a `schema` announcement event in the last `v: 1`
  release plus a changelog fragment and a semver-major release) and a minimum
  30-day overlap window, with `pluk subscribe` skipping and counting
  (`unknownVersionLines`) lines from a newer schema version instead of
  delivering or exiting on them.

## Near term

1. **CLI coverage, breadth and depth:** add and test pattern packs for
   additional active agent CLIs as they become adoption-relevant, and keep the
   existing packs correct as those CLIs change their output. Refreshes are
   report-driven: the classification-coverage objective detects drift, and the
   [drift runbook](runbooks/session-monitoring-failure.md#bundled-pattern-set-drifted)
   covers reporting and fixing it. A scheduled freshness check is deferred until
   another drift incident shows that reports arrive too late.
2. **Operational hardening:** continue replacing tmux/terminal edge cases with
   explicit diagnostics, non-zero exits for operator errors, and isolated tests
   that do not depend on a real agent or external service.
3. **Backend abstraction:** keep the session-backend seam — the
   control-socket protocol in `src/control-protocol.ts` plus the per-backend
   behavior of `attach`, `send`, `sessions` and `watch --capture` — a
   documented compatibility surface with the same additive-only discipline as
   the event schema, so a host that implements it (as Crux's libghostty
   backend does) can be driven without touching pluk.

## Implementation

Pluk is a single TypeScript package published to npm as `@hivecommons/pluk`;
there is no separate Go binary. Consumers integrate in two supported modes:
they shell out to an installed `pluk` CLI and read its JSONL logs (how Hive
and Crux use pluk), or they bundle `@hivecommons/pluk` as an npm dependency
and use the CLI and library that ship with it (how rationguard delivers
rebuttals). In both modes event shapes and user-facing semantics are the
compatibility surface — the behavior other tools depend on. In the bundled
mode that surface also covers the pluk copy embedded in each released
consumer, so behavioral fixes reach a bundling consumer only after that
consumer bumps its dependency and releases again. The README's
[Consumer Integration](README.md#consumer-integration) section states the
modes and the support policy in full.

The backend seam is part of that compatibility surface: the control-socket
protocol (request and reply shapes, the `info`/`type`/`keys`/`capture`/`pipe`/
`attach`/`resize` operations, and the socket's path and ownership rules) and
the per-backend behavior of `attach`, `send`, `sessions` and `watch
--capture` follow the same additive-only discipline as the event schema —
new operations and reply fields may be added, existing ones are not removed
or reinterpreted. A host that serves `<run-dir>/sessions/<session>.sock`
per this contract (as Crux's libghostty backend does, via `crux-session`)
can be driven by pluk without changes on pluk's side.

## Non-goals for now

- A hosted event service or centralized session registry.
- Session hosts beyond tmux and the control-socket protocol. The libghostty
  backend is in scope since Crux ships its side of the protocol (#656); a
  further host is added only when a consumer implements and ships its side,
  not speculatively.
- Agent-control policy decisions; pluk should publish and deliver events, while
  consumers decide how to react.
