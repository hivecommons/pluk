import { log } from './diagnostics.js';

/**
 * Positive-integer environment overrides, shared by the knobs that bound
 * pluk's child-process and socket waits (the tmux query, control-socket and
 * capture-verify timeouts) and by the log-size knobs in run-dir.ts. An unset,
 * empty or invalid value falls back to the production default, so a typo can
 * only restore the default bound, never remove it; an invalid value is warned
 * about once per process on stderr (#818), so the fallback is not silent.
 */

/** Variables already warned about, so a per-write caller warns once per process. */
const warnedInvalidEnv = new Set<string>();

export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  // Fall back rather than exit (#451): this runs inside the pipe-pane watcher,
  // where exiting would silently stop logging. Warn once so it is not silent (#818).
  const key = `${name}=${raw}`;
  if (!warnedInvalidEnv.has(key)) {
    warnedInvalidEnv.add(key);
    log('warn', `${name} is not a positive integer (${JSON.stringify(raw)}); using the default ${fallback}`);
  }
  return fallback;
}
