# Control-socket protocol

This is pluk's side of the protocol it speaks to a session host that is not a
tmux server: what pluk sends, what it reads back, and what it expects of the
host. It is the contract behind
[the compatibility surface](../README.md#the-control-socket-protocol-is-a-compatibility-surface):
new operations and reply fields may be added, and existing ones are not removed
or reinterpreted.

The host that exists today is Crux's `crux-session`. How to build it, how it
behaves internally and what it logs and measures is documented in
[Crux's `docs/session-control.md`](https://github.com/hivecommons/crux/blob/main/docs/session-control.md).
The types are `ControlRequest` and `ControlReply` in
[`src/control-protocol.ts`](../src/control-protocol.ts).

## The socket

The host listens on a Unix-domain socket at
`<run-dir>/sessions/<session>.sock`.

- The run dir is `--run-dir`, else `$PLUK_RUN_DIR`, else
  `$XDG_RUNTIME_DIR/pluk`, else `<tmpdir>/pluk-<uid>`.
- A session name is one or more of the letters, digits, `_` and `-`.
- The path must be a socket, not a symlink to one, and owned by the user
  running pluk. Anything else is ignored, as if it did not exist. The operating
  system limits the path to about 100 bytes.
- pluk checks the type and the owner only. Keeping other users from connecting
  (for Crux, a 0700 directory and a 0600 socket) is the host's job: whoever can
  connect can type into the session and, with `pipe`, run commands.

A live socket wins over a tmux session of the same name. A socket that refuses
connections reads as an ended session; before starting a new host of that name,
`pluk attach` removes it.

## Framing

- Requests and replies are UTF-8 JSON objects, one per line, ending in `\n`.
- One connection carries one request (`attach` is the
  [exception](#attach)). pluk writes the request line and waits, without
  closing its side.
- The host answers with exactly one reply line and then **closes the
  connection**. pluk parses everything it received once the connection closes,
  so a second line, or a connection left open, makes the call fail.
- A connection closed without a parseable reply fails the call.
- A reply pluk reads on one connection may not exceed 4 MiB, and the `attach`
  reply header may not exceed it before its newline: past the bound pluk drops
  the connection and fails the call with `ECONTROLTOOBIG`, because the idle
  timeout cannot stop a host that keeps streaming. The bound is the default of
  the `PLUK_CONTROL_MAX_REPLY_BYTES` environment setting (see the environment
  table in the README); honest replies are screen-sized `capture` results, far
  below it.
- Crux's host reads request lines of at most 8 MiB. pluk does not split or
  check longer ones, so a host should accept at least that much.

## Operations

| `op` | Request fields | Reply fields pluk reads | What pluk expects |
| --- | --- | --- | --- |
| `info` | | `ok`, `error`, `backend`, `exited`, `piped` | Changes nothing; describes the session. |
| `type` | `text` | `ok`, `error` | Types `text` exactly, without pressing Enter. |
| `keys` | `keys` | `ok`, `error` | Presses each entry, named as tmux names keys (`Enter`, `C-c`, `Up`). An entry that names no key is typed as text: `pluk send` without `--literal` or `--enter` sends its whole text this way. |
| `capture` | `scrollback` | `ok`, `error`, `exited`, `text` | Puts the visible screen in `text`, as `tmux capture-pane -p` prints it. With `scrollback: true`, the history too, with wrapped lines joined; no pluk command sends `scrollback` today. |
| `pipe` | `command` | `ok`, `error` | Runs `command` with a POSIX shell and writes the session's output from then on to its stdin, like `tmux pipe-pane`. It replaces the previous pipe, whose stdin is closed. An empty `command` stops piping. |
| `attach` | `cols`, `rows` | `ok`, `error` | Connects a terminal of that size; see [attach](#attach). |
| `resize` | `cols`, `rows` | | Sent only on an `attach` connection, and gets no reply. pluk never sends it as a request of its own, and Crux's host rejects one that is. |

For example:

```json
{"op":"type","text":"hello"}
{"ok":true,"id":"scanner","backend":"libghostty","exited":false,"piped":true}
```

A host answers an operation it cannot do, including one it does not know, with
`"ok":false` and an `error`.

## Reply fields

| Field | Type | Meaning |
| --- | --- | --- |
| `ok` | boolean | Always present. `false` means the request failed. |
| `error` | string | Why it failed. pluk shows it to the user. |
| `code` | string | **Set only by pluk, never by a host.** pluk fills it in when the socket could not be used at all (`ECONNREFUSED`, `ENOENT`, `ETIMEDOUT`, ...). `ECONNREFUSED` and `ENOENT` mean the session has ended. |
| `id` | string | The session name. pluk does not read it. |
| `backend` | string | What runs the terminal, for example `libghostty`. Used in messages and in `pluk sessions --json`, which shows `unknown` when it is absent. |
| `exited` | boolean | `true` once the session's command has ended: the session no longer counts as live. Absent reads as running. |
| `piped` | boolean | Whether a `pipe` command is open now. `pluk attach` and `pluk sessions` need `true` to count the session as piped; `pluk subscribe --stall-after` treats only an explicit `false` as detached. A host should always send it. |
| `text` | string | The `capture` result. Absent reads as an empty screen. |

## attach

1. pluk sends `{"op":"attach","cols":<n>,"rows":<n>}` with its terminal's size.
2. The host sends one reply line. On `"ok":false` pluk reports
   `cannot attach: <error>`.
3. On success the connection stays open. Everything after the reply line is
   terminal output, written to the user's terminal unchanged. pluk has switched
   to the alternate screen and cleared it, so the host paints the current screen
   first and then keeps it current.
4. pluk sends `{"op":"type","text":"..."}` for keyboard input and
   `{"op":"resize","cols":<n>,"rows":<n>}` when its terminal changes size.
   Neither gets a reply: anything the host writes on this connection appears on
   the user's screen.
5. Either side closing the connection ends the attach. pluk closes it on
   `C-b d` or a termination signal. However it ends, pluk then restores the
   terminal modes the output may have changed.

All clients of a session share one terminal size, the latest one set.

## Timing

A host that answers too slowly is treated as not answering.

| Bound | Applies to |
| --- | --- |
| 4 s without data | Each request, and the `attach` handshake up to the reply line. An attached session may then stay idle indefinitely. |
| 5 s in total | Every request except the `attach` handshake and the `watch --capture` polls. pluk makes these from a helper process, which may ask several hosts at once and is stopped after 5 s, its own start-up included. |
| 15 s | Starting a host (below). |

The per-request 4 s bound is the default of the `PLUK_CONTROL_CALL_TIMEOUT_MS`
environment setting, and the 5 s backstop of `PLUK_CONTROL_TIMEOUT_MS` (see
the environment table in the README); the tmux queries have their own
`PLUK_TMUX_QUERY_TIMEOUT_MS`. The `attach` handshake follows the same
`PLUK_CONTROL_CALL_TIMEOUT_MS` bound as every other request, up to its reply
line. The 5 s backstop is enforced to sit at least 1 s above the
4 s call bound, so an inverted pair of overrides cannot make the helper process
stop before the call bound it guards has fired.

What an unanswered request does:

- `send`, `open` and `attach` fail with `session control timed out`.
- `sessions` does not count the session as live and names it in
  `controlError`.
- `clean` keeps the session's files, since a slow host has not ended.
- `watch --capture` counts a failed poll.
- `subscribe --stall-after` draws no conclusion about the pipe.

See [the `pluk open` runbook](../runbooks/open-failure.md) for what an operator
sees.

## Starting a host

Only `pluk attach` starts a host, when no session of that name exists and the
selected backend is `libghostty`. It runs `crux-session` (or the program named
by `PLUK_CRUX_SESSION_BIN`) as

```
crux-session --detach --name=<session> --dir=<dir> --run-dir=<run-dir> --backend=libghostty
```

The command must leave the host running in the background and exit 0 once the
socket is ready, or exit non-zero with the reason on stderr. The session runs a
shell; pluk then sends `pipe` and types the agent CLI's command line into it.
