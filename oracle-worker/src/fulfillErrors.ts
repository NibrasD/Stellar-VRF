/**
 * fulfillErrors.ts — decide whether a failed fulfill() is worth retrying.
 *
 * Before this, every failure was retried (inner retries × outer retries ×
 * reconciliation passes). That is right for transient problems (a stale
 * sequence number, an RPC timeout), but wrong for deterministic ones: a
 * request that was already fulfilled or refunded, a proof the contract
 * rejects, or a consumer callback that traps or exceeds resource limits
 * fails the same way every time. Retrying those only burns simulation
 * calls and, after simulation passes but apply fails, network fees.
 *
 * `terminal`  → stop now; the request is parked (or simply done).
 * `retryable` → transient; normal backoff applies.
 *
 * Anything unrecognised is retryable. The per-request send cap
 * (sendAttempts.ts) still bounds the cost of those.
 */

export type FulfillErrorKind = "terminal" | "retryable";

export interface FulfillErrorClass {
  kind: FulfillErrorKind;
  /** Short machine-friendly reason, e.g. `already_fulfilled`. */
  reason: string;
  /** True when the terminal state means the request needs no more work. */
  settled: boolean;
}

/**
 * Thrown for deterministic failures. Like FulfillAbortedError it must never be
 * retried; unlike it, it says the request itself cannot be served as-is.
 */
export class FulfillTerminalError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly settled: boolean
  ) {
    super(message);
    this.name = "FulfillTerminalError";
  }
}

/**
 * The VRF contract's typed errors (`Error(Contract, #N)`), as fulfill() can
 * return them. The numbers are the `Error` enum in soroban-contract/src/lib.rs;
 * the contract is immutable, so they never change. `contractErrors.test.ts`
 * checks this table against the Rust source.
 *
 * All of them are deterministic: no retry can change the outcome.
 * `settled` = the request needs no more work from this worker.
 */
export const FULFILL_CONTRACT_ERRORS: Readonly<Record<number, [reason: string, settled: boolean]>> = {
  1030: ["request_not_found", false],
  1031: ["already_fulfilled", true],
  1032: ["request_refunded", true],
  1040: ["epoch_revoked", true],
  1041: ["drand_round_mismatch", false],
  1042: ["fulfillment_window_closed", true],
  1043: ["drand_signature_invalid", false],
  1044: ["alpha_seed_mismatch", false],
  1045: ["vrf_proof_invalid", false],
  1046: ["beta_mismatch", false],
  1100: ["contract_internal_state", false],
};

/** First `Error(Contract, #N)` in a simulation error or diagnostic text. */
export function contractErrorCode(text: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  return m ? Number(m[1]) : null;
}

/** Transaction/operation result codes, as they appear in the XDR JSON form. */
const TERMINAL_RESULT_CODES: ReadonlyArray<[RegExp, string]> = [
  [/\btrapped\b|invokeHostFunctionTrapped/, "host_function_trapped"],
  [/resource_limit_exceeded|invokeHostFunctionResourceLimitExceeded/, "resource_limit_exceeded"],
  [/entry_archived|invokeHostFunctionEntryArchived/, "entry_archived"],
  [/tx_insufficient_balance|txInsufficientBalance/, "oracle_insufficient_balance"],
  [/tx_bad_auth|txBadAuth/, "bad_auth"],
];

const RETRYABLE_RESULT_CODES: ReadonlyArray<[RegExp, string]> = [
  [/tx_bad_seq|txBadSeq/, "bad_sequence"],
  [/tx_insufficient_fee|txInsufficientFee/, "insufficient_fee"],
  [/insufficient_refundable_fee|InsufficientRefundableFee/, "insufficient_refundable_fee"],
  [/tx_too_late|txTooLate|tx_too_early|txTooEarly/, "time_bounds"],
];

/**
 * Codes core returns for a transaction it REJECTED at submission, before it
 * entered any ledger. No fee is charged for these, so the fee guard releases
 * the send's reservation (see feeGuard.settleSend). They are the retryable
 * codes above plus the pre-inclusion terminal ones (bad auth, balance).
 */
const PRE_INCLUSION_CODES: ReadonlyArray<RegExp> = [
  ...RETRYABLE_RESULT_CODES.map(([re]) => re),
  /tx_bad_auth|txBadAuth/,
  /tx_insufficient_balance|txInsufficientBalance/,
];

/** True when `detail` is a known pre-inclusion rejection code (no fee charged). */
export function isPreInclusionRejection(detail: unknown): boolean {
  const text = describeResult(detail);
  return PRE_INCLUSION_CODES.some((re) => re.test(text));
}

/** Stable string form of an XDR result object (or anything else). */
export function describeResult(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return String(value);
  }
}

/** Classify a free-form failure description (message, simulation error, result JSON). */
export function classifyFulfillFailure(text: string): FulfillErrorClass {
  const code = contractErrorCode(text);
  if (code !== null) {
    // Any contract error is a deterministic refusal. Codes outside the table
    // (another contract's, e.g. the fee token's) keep their number as reason.
    const known = FULFILL_CONTRACT_ERRORS[code];
    return known
      ? { kind: "terminal", reason: known[0], settled: known[1] }
      : { kind: "terminal", reason: `contract_error_${code}`, settled: false };
  }
  for (const [re, reason] of RETRYABLE_RESULT_CODES) {
    if (re.test(text)) return { kind: "retryable", reason, settled: false };
  }
  for (const [re, reason] of TERMINAL_RESULT_CODES) {
    if (re.test(text)) return { kind: "terminal", reason, settled: false };
  }
  return { kind: "retryable", reason: "unclassified", settled: false };
}

/** Classify a thrown error. FulfillTerminalError keeps its own classification. */
export function classifyFulfillError(err: unknown): FulfillErrorClass {
  if (err instanceof FulfillTerminalError) {
    return { kind: "terminal", reason: err.reason, settled: err.settled };
  }
  const msg = err instanceof Error ? err.message : describeResult(err);
  return classifyFulfillFailure(msg);
}

/**
 * Throw a FulfillTerminalError when `detail` describes a deterministic failure,
 * otherwise a plain Error (which the retry loops treat as transient).
 */
export function failureError(prefix: string, detail: unknown): Error {
  const text = describeResult(detail);
  const cls = classifyFulfillFailure(text);
  const message = `${prefix}: ${text}`;
  return cls.kind === "terminal"
    ? new FulfillTerminalError(message, cls.reason, cls.settled)
    : new Error(message);
}

/** True for errors the retry loops must rethrow immediately. */
export function isNonRetryable(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "FulfillAbortedError" || err.name === "FulfillTerminalError")
  );
}
