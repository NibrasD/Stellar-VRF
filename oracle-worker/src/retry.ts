/**
 * retry.ts — Retry logic with exponential backoff + drand delay detection
 *
 * Handles transient failures in:
 * - drand beacon fetching (network issues, drand node lag)
 * - Soroban RPC calls (rate limits, node restarts)
 * - fulfill() transaction submission (sequence number conflicts, fee bumps)
 */

import { log } from "./utils.js";
import { recordDrandDelay } from "./metrics.js";
import { isNonRetryable } from "./fulfillErrors.js";
import { envInt } from "./envNum.js";

const MAX_RETRIES = envInt("MAX_RETRIES", 5, { min: 0, max: 100 });
const BASE_DELAY_MS = envInt("RETRY_BASE_DELAY_MS", 2000, { min: 0, max: 3_600_000 });
const MAX_DELAY_MS = envInt("RETRY_MAX_DELAY_MS", 60_000, { min: 0, max: 3_600_000 });
const DRAND_LAG_THRESHOLD_ROUNDS = envInt("DRAND_LAG_THRESHOLD", 2, { min: 0, max: 100_000 });

/**
 * Retry an async operation with exponential backoff.
 * @param label   Human-readable name for logging
 * @param fn      The async operation to retry
 * @param retries Max number of attempts (default: MAX_RETRIES)
 */
export async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  retries = MAX_RETRIES,
  shouldRetry: (err: unknown) => boolean = () => true
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!shouldRetry(err)) {
        log.warn(`[Retry] ${label} not retried: ${err instanceof Error ? err.message : err}`);
        throw err;
      }
      const isLast = attempt === retries;

      if (isLast) {
        log.error(`[Retry] ${label} failed after ${retries} attempts.`);
        throw err;
      }

      const delay = Math.min(
        BASE_DELAY_MS * Math.pow(2, attempt - 1),
        MAX_DELAY_MS
      );
      log.warn(
        `[Retry] ${label} attempt ${attempt}/${retries} failed: ${
          err instanceof Error ? err.message : err
        }. Retrying in ${delay}ms…`
      );
      await sleep(delay);
    }
  }

  throw lastError;
}

/**
 * Wait for a drand round with lag detection.
 * Logs a warning and records a metric if the round is delayed.
 *
 * @param targetRound  The drand round number to wait for
 * @param currentRound The latest known drand round
 * @param periodMs     drand chain period in milliseconds
 */
export function checkDrandLag(
  targetRound: number,
  currentRound: number,
  periodMs: number
): void {
  const roundsBehind = targetRound - currentRound;

  if (roundsBehind > DRAND_LAG_THRESHOLD_ROUNDS) {
    const estimatedDelayMs = roundsBehind * periodMs;
    log.warn(
      `[drand] Round ${targetRound} is ${roundsBehind} rounds ahead of current ` +
        `round ${currentRound}. Estimated wait: ${(estimatedDelayMs / 1000).toFixed(1)}s`
    );
    recordDrandDelay();
  }
}

/**
 * Retry a fulfill() transaction with sequence number refresh on conflict.
 * Soroban transactions can fail with "txBadSeq" if two nodes submit simultaneously.
 *
 * `FulfillAbortedError` (deliberate abort, e.g. leadership lost) and
 * `FulfillTerminalError` (deterministic failure, see fulfillErrors.ts) are
 * rethrown immediately instead of being retried.
 */
export async function withFulfillRetry<T>(
  label: string,
  fn: () => Promise<T>
): Promise<T> {
  return withRetry(label, fn, MAX_RETRIES, (err) => !isNonRetryable(err));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
