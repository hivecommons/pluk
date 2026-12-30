import { log, MAX_INTERVAL_MS } from './diagnostics.js';
import { PLUK_EVENT_TYPES, type PlukEventType } from './event.js';
import { LOCAL_STATS_INTERVAL_MS } from './local-stats.js';

export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'text', 'session', 'run-dir', 'cli', 'command', 'cli-args', 'rebuttal',
  'dir', 'rationguard-bin', 'backend', 'patterns-dir', 'pane', 'filter', 'older-than', 'exit-on-lag',
]);

// Value flags where an empty `--name=` means "use the default" instead of an
// error, so scripts passing `--run-dir="$PLUK_RUN_DIR"` with the variable unset
// keep working (#427). Every other value flag rejects empty and whitespace-only values.
export const EMPTY_VALUE_MEANS_DEFAULT: ReadonlySet<string> = new Set(['run-dir']);

const BOOL_FLAGS = new Set([
  'from-beginning', 'verbose', 'include-raw', 'rationguard', 'no-raw',
  'no-open', 'dangerous', 'json', 'enter', 'literal', 'exit-on-gap', 'dry-run', 'active',
  'require-capture',
]);

export const COMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  attach: new Set(['cli', 'command', 'cli-args', 'run-dir', 'rationguard', 'rebuttal', 'no-raw', 'dir', 'no-open', 'verbose', 'dangerous', 'rationguard-bin', 'require-capture', 'backend']),
  open: new Set(['run-dir']),
  sessions: new Set(['run-dir', 'json', 'active']),
  subscribe: new Set(['run-dir', 'filter', 'from-beginning', 'verbose', 'diagnostics', 'stall-after', 'exit-on-gap', 'exit-on-lag']),
  watch: new Set(['cli', 'patterns-dir', 'filter', 'include-raw', 'capture', 'pane', 'diagnostics', 'run-dir', 'stall-after']),
  send: new Set(['session', 'text', 'enter', 'literal', 'run-dir']),
  clean: new Set(['run-dir', 'older-than', 'dry-run', 'json']),
  patterns: new Set(['cli', 'patterns-dir']),
  version: new Set(),
};

// The union is useful for checking the contract, never for authorizing a flag.
export const KNOWN_FLAGS: ReadonlySet<string> = new Set(Object.values(COMMAND_FLAGS).flatMap(flags => [...flags]));

function rejectUnknownFlag(name: string, allowed: ReadonlySet<string>, command: string): void {
  if (!allowed.has(name)) {
    log('error', `unknown flag --${name} for "pluk ${command}" (see pluk ${command} --help)`);
    process.exit(2);
  }
}

export function parseArgs(args: string[], allowed: ReadonlySet<string>, command: string): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (const arg of args) {
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 0) {
        const name = arg.slice(2, eqIdx);
        const value = arg.slice(eqIdx + 1);
        rejectUnknownFlag(name, allowed, command);
        if (BOOL_FLAGS.has(name) && value !== 'true' && value !== 'false') {
          log('error', `--${name} is a boolean flag: use --${name} or --${name}=false`);
          process.exit(2);
        }
        if (VALUE_FLAGS.has(name) && value.trim() === '' && !EMPTY_VALUE_MEANS_DEFAULT.has(name)) {
          log('error', `--${name} requires a non-empty value`);
          process.exit(2);
        }
        flags[name] = value;
      } else {
        const name = arg.slice(2);
        rejectUnknownFlag(name, allowed, command);
        if (VALUE_FLAGS.has(name)) {
          log('error', `--${name} requires a value: use --${name}=<value>`);
          process.exit(2);
        }
        flags[name] = 'true';
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

// --- Shared flag-value semantics for the long-running commands ---
// The two streaming commands (`subscribe`, `watch`) accept the same flags with
// the same grammar, so their value validation lives beside the flag grammar
// itself instead of in one entry module for the other to import (#868).

/**
 * How often a running `pluk watch` checks its log file for rotation. The same
 * tick republishes stats/watch.json (stats/classify.json for the session-less
 * pipe), so it is tied to the cadence that `pluk sessions` uses for its
 * freshness threshold.
 */
export const LOG_ROTATE_CHECK_INTERVAL_MS = LOCAL_STATS_INTERVAL_MS;

export function parseFilter(raw: string | undefined): PlukEventType[] | undefined {
  if (raw === undefined) return undefined;
  const types = raw.split(',').map(t => t.trim());
  for (const t of types) {
    if (!(PLUK_EVENT_TYPES as readonly string[]).includes(t)) {
      log('error', `unknown event type "${t}" (valid: ${PLUK_EVENT_TYPES.join(', ')})`);
      process.exit(2);
    }
  }
  return types as PlukEventType[];
}

// Keep the CLI's whole-second maximum within the shared timer limit. The
// `--diagnostics` and `--stall-after` flags of both streaming commands accept
// the same range because they validate through it (#868).
export const MAX_DIAGNOSTICS_SECONDS = Math.floor(MAX_INTERVAL_MS / 1000);

export function parseDiagnosticsFlag(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === 'true') return raw;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    log('error', `--diagnostics expects a positive number of seconds (or a bare --diagnostics for the 60s default)`);
    process.exit(2);
  }
  if (seconds > MAX_DIAGNOSTICS_SECONDS) {
    log('error', `--diagnostics must be at most ${MAX_DIAGNOSTICS_SECONDS} seconds`);
    process.exit(2);
  }
  return raw;
}

/**
 * Parses the `--stall-after` seconds value both streaming commands accept
 * (`subscribe` for the session'd pipeline, `watch` for the session-less
 * classify pipe): a positive whole-or-fractional number of seconds within the
 * shared timer limit. Logs the error and exits 2 on any other value, so the
 * two commands can never drift apart on the accepted range (#868). Watch's
 * extra session-positional rejection stays in its entry module, where the
 * command-specific context lives.
 */
export function parseStallAfterSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_DIAGNOSTICS_SECONDS) {
    log('error', `--stall-after expects a positive number of seconds (at most ${MAX_DIAGNOSTICS_SECONDS})`);
    process.exit(2);
  }
  return seconds;
}

