/**
 * envNum.ts — strict integer environment variables.
 *
 * `parseInt()` turns a typo into `NaN` (or silently drops a suffix), and a
 * `NaN` timeout or limit does not fail: it quietly disables the code that uses
 * it. `envInt()` returns the default when the variable is unset or empty and
 * otherwise refuses to start unless the value is an integer in range.
 */

export interface IntBounds {
  min?: number;
  max?: number;
}

/** Parse `raw` as an integer in `[min, max]`; throws a startup error naming `name` otherwise. */
export function parseIntStrict(name: string, raw: string, { min, max }: IntBounds = {}): number {
  const text = raw.trim();
  const value = /^[+-]?\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: expected an integer`);
  }
  if (min !== undefined && value < min) {
    throw new Error(`Invalid ${name}=${value}: must be >= ${min}`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`Invalid ${name}=${value}: must be <= ${max}`);
  }
  return value;
}

/** Integer env var `name`, or `fallback` when unset or empty. */
export function envInt(name: string, fallback: number, bounds: IntBounds = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return parseIntStrict(name, raw, bounds);
}
