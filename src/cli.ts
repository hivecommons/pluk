#!/usr/bin/env node

// The pluk CLI entry point: bin-name dispatch, --help handling and the usage
// text. The subcommand implementations live in sibling modules so concurrent
// PRs touch separate files instead of one 800-line hotspot (#725): the
// streaming pair in cli-subscribe.ts and cli-watch.ts, the one-shot commands
// (attach, open, sessions, send, patterns, clean) in cli-commands.ts.

import { basename } from 'node:path';
import { ANSI_BOLD, ANSI_CYAN, ANSI_DIM, paintStdout } from './ansi.js';
import { log } from './diagnostics.js';
import { packageVersion } from './version.js';
import { COMMAND_FLAGS, parseArgs } from './cli-args.js';
import { cmdSubscribe } from './cli-subscribe.js';
import { cmdWatch } from './cli-watch.js';
import { cmdAttach, cmdClean, cmdOpen, cmdPatterns, cmdSend, cmdSessions } from './cli-commands.js';

function usage(): void {
  console.log(`${paintStdout(ANSI_BOLD, 'pluk')} — structured events from AI agent terminal output

${paintStdout(ANSI_CYAN, 'Usage:')}
  pluk attach <session> [--cli=claude] [--rationguard] [--rationguard-bin=<cmd>] [--rebuttal=send] [--dangerous] [--verbose] [--command=<cmd>] [--cli-args=<args>] [--run-dir=<path>] [--no-raw] [--dir=<path>] [--no-open] [--require-capture] [--backend=tmux|libghostty]
  pluk open <session> [--run-dir=<path>]
  pluk sessions [--run-dir=<path>] [--json] [--active]
  pluk subscribe <session> [--run-dir=<path>] [--filter=type1,type2] [--from-beginning] [--verbose] [--diagnostics[=secs]] [--stall-after=<secs>] [--exit-on-gap] [--exit-on-lag=<bytes>]
  pluk watch [session] [--cli=claude] [--filter=type1,type2] [--include-raw] [--capture[=ms]] [--diagnostics[=secs]] [--patterns-dir=<dir>] [--pane=<pane>] [--run-dir=<path>] [--stall-after=<secs>]
  pluk send <session> [--session=<session>] --text="<text>" [--enter] [--literal] [--run-dir=<path>]
  pluk clean [--older-than=<days>] [--dry-run] [--run-dir=<path>] [--json]
  pluk patterns [--cli=claude] [--patterns-dir=<dir>]
  pluk version

${paintStdout(ANSI_CYAN, 'Commands:')}
  attach      Create tmux (or libghostty) session, start AI CLI, wire pluk + rationguard
  open        Connect this terminal to a running session (C-b d detaches)
  sessions    List active pluk-monitored sessions (alias: ls)
  subscribe   Tail a pluk JSONL log file (from pluk watch or any other publisher)
  watch       Classify stdin line-by-line, or poll whole rendered frames (--capture) (alias: classify)
  send        Send text to a session (inject rebuttals, commands)
  clean       Prune ended sessions' logs and per-session stats snapshots older than a retention age
  patterns    Show loaded patterns for a CLI
  version     Print version
  --help, -h  Show this usage (also works after a subcommand; in send, -h is message text once the session is known)

${paintStdout(ANSI_CYAN, 'Exit codes:')}
  0  success — also watch/subscribe stopped by SIGINT or SIGTERM, and a
     subscribe whose stdout reader closed the pipe (EPIPE)
  1  runtime failure, or a bad invocation the flag parser cannot see:
     unknown command, missing <session> (attach/subscribe/send/open) or
     --text (send), unreadable logs/ (sessions), failed tmux send (send), sustained
     capture-pane failure (watch --capture), --stall-after breach or
     --exit-on-gap rotation gap or sustained --exit-on-lag (subscribe), a classify-objective breach
     (watch --stall-after, session-less), files that could not be pruned (clean)
  2  usage error in the flags themselves: unknown or wrong-subcommand flag,
     missing, empty or invalid flag value, an invalid --backend or
     PLUK_SESSION_BACKEND value, or clean without a retention age

${paintStdout(ANSI_CYAN, 'Examples:')}
  ${paintStdout(ANSI_DIM, '# One command: tmux + claude + pluk + rationguard')}
  pluk attach my-agent --cli=claude --rationguard --rebuttal=send

  ${paintStdout(ANSI_DIM, '# Just tmux + pluk (no rationguard)')}
  pluk attach my-agent --cli=claude

  ${paintStdout(ANSI_DIM, '# Attach to existing tmux session')}
  pluk attach my-agent --cli=goose --rationguard

  ${paintStdout(ANSI_DIM, "# See what's running")}
  pluk sessions

  ${paintStdout(ANSI_DIM, '# Subscribe to events from a running pluk publisher')}
  pluk subscribe my-agent --filter=rate_limit,error,state_change

  ${paintStdout(ANSI_DIM, '# Manual: pipe agent output through the classifier')}
  tmux pipe-pane -t my-agent "PLUK_RUN_DIR=\$PLUK_RUN_DIR pluk watch my-agent --cli=claude >> \$PLUK_RUN_DIR/logs/my-agent.jsonl"
`);
}

// Dedicated bin names are pinned to one subcommand; the generic `pluk` bin
// reads it from argv. Keep this the only place that mapping lives.
const BIN_COMMANDS: Record<string, string> = {
  'pluk-send': 'send',
  'pluk-subscribe': 'subscribe',
  'pluk-classify': 'classify',
};

function resolveCommand(bin: string, args: string[]): { command: string | undefined; rest: string[] } {
  const pinned = BIN_COMMANDS[bin];
  return pinned !== undefined
    ? { command: pinned, rest: args }
    : { command: args[0], rest: args.slice(1) };
}

// `--help` is always a flag to parseArgs, but `-h` is a positional, so inside
// `send` it is message text once the session is known — either from the
// leading positional or from `--session=` (mirrors cmdSend's split).
function wantsHelp(command: string | undefined, rest: string[]): boolean {
  if (command === '--help' || command === '-h') return true;
  const isSend = command === 'send';
  let sessionKnown = isSend && rest.some((arg) => arg.startsWith('--session='));
  for (const arg of rest) {
    if (arg === '--help') return true;
    if (arg === '-h' && !sessionKnown) return true;
    if (isSend && !arg.startsWith('--')) sessionKnown = true;
  }
  return false;
}

function main(): void {
  const bin = basename(process.argv[1] ?? '');
  const args = process.argv.slice(2);
  const { command, rest } = resolveCommand(bin, args);

  if (wantsHelp(command, rest)) {
    usage();
    return;
  }

  try {
    switch (command) {
      case 'attach':
        cmdAttach(rest);
        break;
      case 'open':
        cmdOpen(rest);
        break;
      case 'sessions':
      case 'ls':
        cmdSessions(rest);
        break;
      case 'subscribe':
        cmdSubscribe(rest);
        break;
      case 'watch':
      case 'classify':
        cmdWatch(rest);
        break;
      case 'send':
        cmdSend(rest);
        break;
      case 'clean':
        cmdClean(rest);
        break;
      case 'patterns':
        cmdPatterns(rest);
        break;
      case 'version':
        parseArgs(rest, COMMAND_FLAGS['version']!, 'version');
        console.log(`@hivecommons/pluk ${packageVersion()}`);
        break;
      case undefined:
        usage();
        break;
      default:
        log('error', `Unknown command: ${command}`, '');
        usage();
        process.exit(1);
    }
  } catch (err) {
    log('error', `${(err as Error).message}`);
    process.exit(1);
  }
}

main();
