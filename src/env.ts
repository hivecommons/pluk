/**
 * Positive-integer environment overrides, shared by the knobs that bound
 * pluk's child-process and socket waits (the tmux query, control-socket and
 * capture-verify timeouts). An unset, empty or invalid value falls back to
 * the production default, so a typo can only restore the default bound,
 * never remove it.
 */
export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
