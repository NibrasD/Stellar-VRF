/**
 * index.ts — Oracle Worker entry point (HA-enabled)
 *
 * Main event loop with leader election:
 *   1. Start health HTTP server (all instances)
 *   2. Run leader election — only leader processes requests
 *   3. Leader: a supervised listener session (restarted on crash; leadership
 *      relinquished if it keeps crashing) that first reconciles against
 *      contract state, then polls for VRF request events, re-reconciling
 *      every RECONCILE_INTERVAL_MS
 *   4. For each new request:
 *      a. Check if already fulfilled (idempotency)
 *      b. Wait for the required drand round (with lag detection)
 *      c. Fetch the drand beacon (with retry)
 *      d. Read request context from contract storage
 *      e. Generate BLS-VRF proof off-chain
 *      f. Submit fulfill() transaction (with retry)
 *      g. Record metrics
 *   5. Standby: watches for leader failure, takes over automatically
 */

import { printConfig, NETWORK_PASSPHRASE, CHANNEL_KEYPAIRS, CHANNEL_MIN_BALANCE_STROOPS } from "./config.js";
import {
  createServer,
  startListenerLoop,
  fetchRequestContext,
  isRequestFulfilled,
  findPendingRequests,
  readFeeAmount,
  readFeeToken,
  readOracleBalance,
  readRequester,
  readRequestFee,
  readEpoch,
  readRequestEpoch,
  hasPendingCallback,
} from "./listener.js";
import { FeeGuard, feeGuardOptionsFromEnv, formatXlm, type Funding } from "./feeGuard.js";
import { createSpendLedger, createPaidExposureLedger } from "./spendLedger.js";
import { SendAttemptTracker, sendAttemptOptionsFromEnv } from "./sendAttempts.js";
import { Asset } from "@stellar/stellar-sdk";
import { waitAndFetchBeacon, computeCurrentRound } from "./drand.js";
import { FulfillTerminalError } from "./fulfillErrors.js";
import { verifyChainConfig, chainConfigSkipPolicyError, feeTokenPolicyError } from "./configCheck.js";
import { readChainConfig } from "./listener.js";
import {
  DRAND_GENESIS_TIME,
  DRAND_PUBLIC_KEY,
  ORACLE_KEYS,
  AUTO_DELIVER,
  DELIVER_MAX_RESOURCE_FEE_STROOPS,
  CONTRACT_ADDRESS,
  TIMEOUT_ROUNDS,
  WORKER_CONCURRENCY,
} from "./config.js";
import { KeyedMutex, TaskPool } from "./concurrency.js";
import { SourcePool } from "./channels.js";
import { Networks } from "@stellar/stellar-sdk";
import { generateVrfProof } from "./vrf.js";
import { selectKeySet } from "./keys.js";
import { deliverBestEffort } from "./deliver.js";
import { submitFulfillment } from "./fulfiller.js";
import { log, bytesToHex, sleep } from "./utils.js";
import {
  startLeaderElection,
  isLeader,
  getInstanceId,
  relinquishLeadership,
} from "./leader.js";
import { startHealthServer } from "./health.js";
import {
  recordFulfillment,
  recordFailure,
  recordRequestSeen,
  recordRequestSettled,
  recordListenerStarted,
  recordListenerStopped,
  recordListenerRestart,
  recordFeeDeferred,
  recordUnpaidFulfilled,
  recordOracleBalance,
  recordUnpaidSpendWindow,
  recordUnpaidBudget,
  recordTerminalFailure,
} from "./metrics.js";
import { withRetry, withFulfillRetry, checkDrandLag } from "./retry.js";
import { DRAND_PERIOD } from "./config.js";
import { ListenerSupervisor } from "./supervisor.js";
import { rpc, type Keypair } from "@stellar/stellar-sdk";
import type { VrfRequestEvent } from "./listener.js";

// Track in-flight requests to avoid double-processing
const processingRequests = new Set<string>();

/** A real Stellar account (G…) or contract (C…) StrKey. */
const STRKEY_RE = /^[GC][A-Z2-7]{55}$/;

// FeeAmount only means stroops when FeeToken is the native XLM SAC.
const NATIVE_TOKEN_ID = Asset.native().contractId(NETWORK_PASSPHRASE);
const feeGuardOptions = feeGuardOptionsFromEnv(NATIVE_TOKEN_ID);
const feeGuardServer = createServer();
// Shared with the leader lease backend: Redis in HA, a file otherwise. The
// unpaid budget is therefore per deployment, not per process.
const spendLedger = createSpendLedger();
const feeGuard = new FeeGuard(
  {
    readFeeAmount: () => readFeeAmount(feeGuardServer),
    readFeeToken: () => readFeeToken(feeGuardServer),
    readRequestFee: (id) => readRequestFee(feeGuardServer, id),
    readBalance: () => readOracleBalance(feeGuardServer),
    readRequester: (id) => readRequester(feeGuardServer, id),
    ledger: spendLedger,
    // Same backend (Redis in HA), separate key: fees at risk on paid requests.
    paidLedger: createPaidExposureLedger(),
    now: Date.now,
    onBalance: recordOracleBalance,
    onUnpaidSpend: recordUnpaidSpendWindow,
  },
  feeGuardOptions
);
recordUnpaidBudget(feeGuardOptions.unpaidBudgetStroops);

// Per-request cap on sendTransaction() calls across ALL retries and
// reconciliation passes, so a request that keeps failing after simulation
// cannot drain network fees without limit (see sendAttempts.ts).
const sendAttempts = new SendAttemptTracker(sendAttemptOptionsFromEnv());

/**
 * How often the leader re-reconciles against contract state while running.
 * Startup reconciliation alone is not enough: a request whose event is missed
 * mid-session (RPC hiccup, cursor resync that skips ahead) would otherwise
 * wait for the next leadership change to be noticed.
 */
const RECONCILE_INTERVAL_MS = parseInt(process.env.RECONCILE_INTERVAL_MS || "120000", 10);

/**
 * Requests being handled, whether an event or reconciliation found them: one
 * pool, so both together stay within WORKER_CONCURRENCY. It outlives listener
 * sessions; each task checks that its own session is still current.
 */
const requestPool = new TaskPool(WORKER_CONCURRENCY, (id, err) =>
  log.error(`Failed to handle request ${id}: ${err instanceof Error ? err.message : err}`)
);

/** Serializes on-chain submissions per source account (sequence numbers). */
const accountLocks = new KeyedMutex();

/**
 * Transaction sources for fulfill(): the operator account plus any channel
 * accounts (channels.ts). One source carries one fulfillment per ledger.
 */
const sourcePool = new SourcePool(CHANNEL_KEYPAIRS);

/**
 * A channel whose balance is below CHANNEL_MIN_BALANCE_XLM is taken out of
 * rotation (its sends would fail or drain it); the operator account and the
 * other channels keep serving. Checked before a channel is used and again on
 * every reconciliation pass, so a topped-up channel comes back by itself.
 */
async function channelUsable(server: rpc.Server, channel: Keypair): Promise<boolean> {
  const pub = channel.publicKey();
  try {
    const balance = BigInt((await server.getAccountEntry(pub)).balance);
    if (balance >= CHANNEL_MIN_BALANCE_STROOPS) return true;
    sourcePool.disable(pub, `balance ${formatXlm(balance)} below ${formatXlm(CHANNEL_MIN_BALANCE_STROOPS)}`);
    log.warn(`Channel ${pub} is below its minimum balance (${formatXlm(balance)}): not used until it is topped up.`);
  } catch (err) {
    sourcePool.disable(pub, "account not readable");
    log.warn(`Channel ${pub} could not be read (${err instanceof Error ? err.message : err}): not used for now.`);
  }
  return false;
}

async function recheckDisabledChannels(server: rpc.Server): Promise<void> {
  for (const pub of [...sourcePool.disabledChannels().keys()]) {
    try {
      const balance = BigInt((await server.getAccountEntry(pub)).balance);
      if (balance >= CHANNEL_MIN_BALANCE_STROOPS) {
        sourcePool.enable(pub);
        log.info(`Channel ${pub} is funded again (${formatXlm(balance)}): back in rotation.`);
      }
    } catch {
      // still unreadable: stays disabled
    }
  }
}

/** Run `fn` with one free transaction source: a usable channel, or the operator (`signer`) itself. */
async function withSource<T>(server: rpc.Server, signer: Keypair, fn: (source: Keypair) => Promise<T>): Promise<T> {
  for (;;) {
    const done = await sourcePool.run(async (slot) => {
      if (slot !== null && !(await channelUsable(server, slot))) return { retry: true as const };
      const source = slot ?? signer;
      return { retry: false as const, value: await accountLocks.run(source.publicKey(), () => fn(source)) };
    });
    if (!done.retry) return done.value;
  }
}

/**
 * The contract rejects fulfill() once the current drand round is past
 * `required_round + TIMEOUT_ROUNDS` (after that the request can only be
 * refunded). Stop two rounds early: the transaction still has to reach a
 * ledger, and a doomed send only costs fees.
 */
const WINDOW_MARGIN_ROUNDS = 2;
function fulfillWindowClosed(requiredRound: bigint): boolean {
  const now = BigInt(computeCurrentRound(Date.now() / 1000));
  return now > requiredRound + BigInt(TIMEOUT_ROUNDS - WINDOW_MARGIN_ROUNDS);
}

/**
 * The contract never binds a request to a drand round more than
 * `MAX_ROUND_OFFSET` (200) rounds past the current one. An event that claims
 * a round further ahead did not come from a valid request (or the local clock
 * is badly off), and waiting for it would hold a slot for a long time.
 */
const MAX_ROUND_OFFSET = 200n;
function roundTooFarAhead(requiredRound: bigint): boolean {
  const now = BigInt(computeCurrentRound(Date.now() / 1000));
  return requiredRound > now + MAX_ROUND_OFFSET;
}

async function handleRequest(event: VrfRequestEvent): Promise<void> {
  // Double-check leadership before every request
  if (!isLeader()) {
    log.info(`[${getInstanceId()}] Skipping request ${event.requestId} — not leader.`);
    return;
  }

  const reqKey = event.requestId.toString();

  // Guard against concurrent processing of the same request
  if (processingRequests.has(reqKey)) {
    log.info(`Request ${event.requestId} is already being processed, skipping.`);
    return;
  }

  // Fulfillment window, checked before any RPC call: after a restart the
  // listener replays up to a day of request events, and almost all of them
  // are long past the point where fulfill() is accepted.
  if (fulfillWindowClosed(event.requiredRound)) {
    log.info(
      `Request ${event.requestId} is past its fulfillment window (round ${event.requiredRound} + ` +
        `${TIMEOUT_ROUNDS}); skipping. If still open it can be refunded with timeout_refund().`
    );
    return;
  }

  if (roundTooFarAhead(event.requiredRound)) {
    log.warn(
      `Request ${event.requestId} requires drand round ${event.requiredRound}, more than ` +
        `${MAX_ROUND_OFFSET} rounds past the current round; skipping (check the event source ` +
        `and the system clock).`
    );
    return;
  }

  processingRequests.add(reqKey);
  recordRequestSeen();
  const startMs = Date.now();
  let funding: Funding = "paid";

  try {
    const server = createServer();

    // 1. Idempotency check — skip if already fulfilled
    const fulfilled = await withRetry(
      `is_fulfilled(${event.requestId})`,
      () => isRequestFulfilled(server, event.requestId)
    );
    if (fulfilled) {
      sendAttempts.clear(event.requestId);
      log.info(`Request ${event.requestId} already fulfilled, skipping.`);
      return;
    }

    // 1a. Parked requests: send allowance already used up. Skip BEFORE waiting
    // for drand or generating a proof, so reconciliation passes cost nothing.
    if (sendAttempts.isExhausted(event.requestId)) {
      recordFeeDeferred();
      log.warn(
        `Request ${event.requestId} is parked: ${sendAttempts.count(event.requestId)}/` +
          `${sendAttempts.limit} fulfill sends already spent. Not retrying ` +
          `(the requester can timeout_refund()).`
      );
      return;
    }

    // 1b. Economic guard — decide BEFORE waiting for drand or doing any work
    // whether this request may cost the oracle money (see feeGuard.ts).
    const decision = await feeGuard.check(
      event.requestId,
      STRKEY_RE.test(event.requester) ? event.requester : null
    );
    if (!decision.allow) {
      recordFeeDeferred();
      log.warn(
        `Deferring request ${event.requestId}: ${decision.reason}. It stays pending on-chain ` +
          `(reconciliation will retry; the requester can timeout_refund()).`
      );
      return;
    }
    funding = decision.funding;
    if (funding !== "paid") log.info(`  Fee guard: ${decision.reason}`);

    log.info(`═══ Processing VRF request #${event.requestId} ═══`);
    log.info(`  Requester:      ${event.requester}`);
    log.info(`  Required round: ${event.requiredRound}`);

    // 2. Wait for and fetch the drand beacon (with lag detection + retry)
    // Genesis/period come from config (verified against the contract at
    // startup by configCheck.ts), never a hard-coded quicknet constant.
    const currentRound = computeCurrentRound(Date.now() / 1000);
    checkDrandLag(Number(event.requiredRound), currentRound, DRAND_PERIOD * 1000);

    log.info(`  Waiting for drand round ${event.requiredRound}…`);
    const beacon = await withRetry(
      `drand_beacon(round=${event.requiredRound})`,
      () => waitAndFetchBeacon(Number(event.requiredRound))
    );

    log.info(`  drand beacon received:`);
    log.info(`    Round:      ${beacon.round}`);
    log.info(`    Signature:  ${beacon.signature.slice(0, 32)}…`);
    log.info(`    Randomness: ${beacon.randomness.slice(0, 32)}…`);

    // 3. Fetch request context from contract storage (with retry)
    log.info(`  Fetching request context from contract…`);
    const context = await withRetry(
      `fetch_context(${event.requestId})`,
      () => fetchRequestContext(server, event.requestId)
    );
    log.info(`  Context: ${bytesToHex(context).slice(0, 32)}… (${context.length} bytes)`);

    // 4. Generate the BLS-VRF proof with the keys of the request's epoch.
    // The epoch comes from the request event, or from storage for requests
    // recovered by reconciliation. Never assume an epoch: a wrong one makes
    // alpha differ and the proof is rejected.
    const epochId =
      event.epochId ??
      (await withRetry(`request_epoch(${event.requestId})`, () =>
        readRequestEpoch(server, event.requestId)
      ));
    if (epochId === null) {
      throw new FulfillTerminalError(
        `request ${event.requestId} has no RequestEpoch entry`,
        "request_missing",
        false
      );
    }
    const epoch = await withRetry(`epoch(${epochId})`, () => readEpoch(server, epochId));
    if (!epoch) {
      throw new FulfillTerminalError(`Epoch(${epochId}) not found`, "epoch_missing", false);
    }
    if (epoch.status === "Revoked") {
      throw new FulfillTerminalError(
        `epoch ${epochId} is revoked; request ${event.requestId} can only be emergency_refund()ed`,
        "epoch_revoked",
        true
      );
    }
    const keys = selectKeySet(ORACLE_KEYS, epoch);
    if (!keys) {
      throw new FulfillTerminalError(
        `no configured key set serves epoch ${epochId} (operator ${epoch.oracleAddress}); ` +
          `configure it as ORACLE_PREVIOUS_* to fulfill this request`,
        "no_key_for_epoch",
        false
      );
    }
    log.info(`  Generating BLS-VRF proof (epoch ${epochId}, ${keys.label} keys)…`);
    const proof = generateVrfProof(event.requestId, context, beacon, epochId, keys, CONTRACT_ADDRESS);

    // 5. Re-verify leadership immediately before spending money.
    //
    // Steps 2–4 can block for a long time (waiting for a future drand round can
    // take tens of seconds). In that window this process may have been paused,
    // partitioned or GC-stalled past the lease TTL, in which case the standby
    // has legitimately taken over. Submitting now would make us a zombie
    // leader: the on-chain `Fulfilled` flag still keeps the RESULT correct, but
    // we would burn fees on a transaction that is going to be rejected, and
    // behave like a split brain.
    //
    // The check is repeated inside the retry callback because retries add more
    // delay after this point.
    if (!isLeader()) {
      log.warn(
        `[${getInstanceId()}] Lost leadership while preparing request ${event.requestId} — ` +
          `discarding instead of submitting.`
      );
      return;
    }

    // Leadership AND the fee guard are re-checked before EVERY
    // sendTransaction(): the outer withFulfillRetry attempts and
    // submitFulfillment's own inner retries. For budget-funded requests each
    // send reserves its maximum fee in the shared ledger first, so retries and
    // ambiguous timeouts count against the budget. A FulfillAbortedError is
    // terminal — withFulfillRetry does not retry it.
    const sendFunding = funding;
    // One submission at a time per signing account. Re-check the window once
    // the lock is held: the request may have waited behind others.
    const txHash = await withSource(server, keys.stellar, (source) => {
      if (fulfillWindowClosed(event.requiredRound)) {
        throw new FulfillTerminalError(
          `request ${event.requestId} passed its fulfillment window while queued`,
          "fulfill_window_closed",
          true
        );
      }
      return withFulfillRetry(
      `fulfill(${event.requestId})`,
      () =>
        submitFulfillment(server, event.requestId, proof, keys.stellar, isLeader, async (maxFee, sendId) => {
          // Per-request send cap first: it is free to check and never reserves
          // shared budget for a send that will be refused anyway.
          if (sendAttempts.isExhausted(event.requestId)) {
            return sendAttempts.tryReserve(event.requestId); // yields the refusal reason
          }
          const gate = await feeGuard.authorizeSend(sendFunding, maxFee, sendId, event.requestId);
          if (!gate.ok) return gate;
          const cap = sendAttempts.tryReserve(event.requestId);
          const reservation = gate.reservation;
          if (!cap.ok) {
            // Not sending: undo the fee reservation.
            if (reservation) await feeGuard.settleSend(reservation, "not_included");
            return cap;
          }
          return {
            ok: true as const,
            settle: reservation
              ? (outcome, tx) => feeGuard.settleSend(reservation, outcome, tx)
              : undefined,
          };
        }, source)
      );
    });
    sendAttempts.clear(event.requestId);

    const durationMs = Date.now() - startMs;
    recordFulfillment(durationMs);
    if (funding !== "paid") recordUnpaidFulfilled();
    feeGuard.invalidateBalance(); // the submission just changed it

    log.success(`═══ Request #${event.requestId} fulfilled (${durationMs}ms) ═══`);
    log.success(`  TX hash: ${txHash}`);
    log.success(`  Beta:    ${bytesToHex(proof.betaOutput)}`);

    // 6. Callback delivery is a separate transaction and cannot change the
    // result. One best-effort attempt, paid by the current operator account.
    if (AUTO_DELIVER && isLeader()) {
      const pendingCb = await hasPendingCallback(server, event.requestId).catch(() => false);
      if (pendingCb) {
        const payer = ORACLE_KEYS[0].stellar;
        await accountLocks.run(payer.publicKey(), () =>
          deliverBestEffort(server, event.requestId, payer, DELIVER_MAX_RESOURCE_FEE_STROOPS, {
            isLeader,
            checkFunds: (maxFee) => feeGuard.checkBalanceFloor(maxFee),
          })
        );
        feeGuard.invalidateBalance();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordFailure(msg);
    feeGuard.invalidateBalance(); // a failed send may still have charged a fee
    if (err instanceof FulfillTerminalError) {
      // Deterministic: the same inputs fail the same way. Park the request so
      // reconciliation stops spending on it (see fulfillErrors.ts).
      recordTerminalFailure(err.reason);
      if (err.settled) {
        sendAttempts.clear(event.requestId);
        log.info(`Request ${event.requestId} needs no further work (${err.reason}).`);
      } else {
        sendAttempts.park(event.requestId);
        log.warn(
          `Request ${event.requestId} parked after terminal failure (${err.reason}); ` +
            `not retrying. The requester can timeout_refund().`
        );
      }
    }
    if (err instanceof Error && err.name === "FulfillAbortedError" && !/leadership lost/.test(msg)) {
      recordFeeDeferred(); // refused at send time by the fee guard; stays pending on-chain
    }
    log.error(`Failed to process request ${event.requestId}: ${msg}`);
    if (err instanceof Error && err.stack) {
      log.error(`  Stack: ${err.stack}`);
    }
  } finally {
    processingRequests.delete(reqKey);
    recordRequestSettled();
  }
}

/**
 * Recover work from contract STATE (not events) and process it.
 *
 * Runs at the start of every listener session — i.e. on process start, on
 * failover, and after every listener restart — and then periodically. Safe to
 * run repeatedly: the pool and `handleRequest()` skip anything already in
 * flight or fulfilled, and the contract rejects duplicates regardless.
 *
 * Returns once the open requests are queued, not once they are handled.
 */
async function reconcile(server: rpc.Server, isCurrent: () => boolean): Promise<void> {
  // Settle fee reservations of sends whose outcome was unknown (RPC error or
  // confirmation timeout): SUCCESS releases, FAILED keeps, NOT_FOUND after the
  // tx's maxTime has passed releases (it can never be included).
  if (feeGuard.pendingCount() > 0) {
    try {
      const n = await feeGuard.resolvePending(async (hash) => {
        const r = await server.getTransaction(hash);
        const status =
          r.status === rpc.Api.GetTransactionStatus.SUCCESS
            ? "SUCCESS"
            : r.status === rpc.Api.GetTransactionStatus.FAILED
              ? "FAILED"
              : "NOT_FOUND";
        return { status, latestLedgerCloseTimeMs: Number(r.latestLedgerCloseTime) * 1000 };
      });
      if (n > 0) log.info(`Fee guard: settled ${n} send(s) whose outcome was unknown.`);
    } catch (err) {
      log.warn(`Fee guard: could not resolve pending sends (${err instanceof Error ? err.message : err}).`);
    }
  }
  await recheckDisabledChannels(server);
  const pending = await findPendingRequests(server);
  for (const p of pending) {
    requestPool.submit(p.requestId.toString(), async () => {
      if (!isCurrent()) return;
      await handleRequest({
        requestId: p.requestId,
        requester: "(recovered by reconciliation)",
        epochId: p.epochId,
        requiredRound: p.requiredRound,
        ledger: 0,
      });
    });
  }
}

/** One listener session: reconcile, then poll events (with periodic reconcile). */
async function runListenerSession(isCurrent: () => boolean): Promise<void> {
  log.info(`[${getInstanceId()}] Starting listener session.`);
  const server = createServer();

  // Requests an older session queued but never started: reconciliation below
  // finds them again, for this session.
  requestPool.dropQueued();

  try {
    await reconcile(server, isCurrent);
  } catch (err) {
    // Not fatal: live events still flow, and the periodic pass below retries.
    log.error(
      `Startup reconciliation failed (will retry every ${RECONCILE_INTERVAL_MS}ms): ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isCurrent()) return;

  await startListenerLoop(server, handleRequest, isCurrent, {
    periodic: () => reconcile(server, isCurrent),
    periodicEveryMs: RECONCILE_INTERVAL_MS,
    pool: requestPool,
  });
}

const supervisor = new ListenerSupervisor({
  runSession: runListenerSession,
  isLeader,
  relinquish: relinquishLeadership,
  sleep,
  now: Date.now,
  log,
  onSessionStart: recordListenerStarted,
  onSessionEnd: recordListenerStopped,
  onRestart: recordListenerRestart,
});

function onBecomeLeader(): void {
  log.info(`[${getInstanceId()}] Became LEADER — starting supervised event listener.`);
  supervisor.start().catch((err) => {
    // The supervisor itself handles session crashes; reaching here means a
    // bug in the supervisor. Do not keep a lease we cannot serve.
    log.error(`Supervisor failed unexpectedly: ${err}`);
    void relinquishLeadership(`supervisor failure: ${err}`);
  });
}

function onLoseLeadership(): void {
  supervisor.stop();
  log.warn(`[${getInstanceId()}] Not leader — listener stopped, no new fulfillments.`);
  // In-flight requests re-check isLeader() before submitting and abort.
}

async function main(): Promise<void> {
  console.log("\n");
  console.log("  ╔═══════════════════════════════════════════════════╗");
  console.log("  ║  Soroban VRF Oracle Worker — HA Mode Starting    ║");
  console.log("  ╚═══════════════════════════════════════════════════╝");
  console.log("\n");

  printConfig();

  for (const k of ORACLE_KEYS) {
    log.info(
      `Oracle ${k.label} keys: ${k.stellar.publicKey()} / BLS ${bytesToHex(k.blsPublicKey).slice(0, 40)}…`
    );
  }
  log.info(`Instance ID: ${getInstanceId()}`);

  // The contract is the single source of truth for drand genesis/period/key
  // and the oracle keys. Refuse to start when the environment disagrees:
  // every proof would be rejected on-chain and still cost fees.
  const skipCheck = (process.env.SKIP_CHAIN_CONFIG_CHECK || "").toLowerCase() === "true";
  const skipPolicy = chainConfigSkipPolicyError(
    skipCheck,
    NETWORK_PASSPHRASE,
    process.env.NODE_ENV,
    Networks.PUBLIC
  );
  if (skipPolicy) throw new Error(skipPolicy);
  if (skipCheck) {
    log.warn("SKIP_CHAIN_CONFIG_CHECK=true: NOT verifying config against the contract (debug only).");
  } else {
    await verifyChainConfig(
      {
        drandGenesisTime: DRAND_GENESIS_TIME,
        drandPeriod: DRAND_PERIOD,
        drandPublicKeyHex: DRAND_PUBLIC_KEY,
        oracleKeys: ORACLE_KEYS.map((k) => ({
          label: k.label,
          blsPublicKey: k.blsPublicKey,
          address: k.stellar.publicKey(),
        })),
      },
      () => withRetry("read_chain_config", () => readChainConfig(feeGuardServer))
    );
    log.info("Chain config check: drand genesis/period/key match the contract and a key set serves the active epoch.");
  }

  // Report the economic posture up front so operators see it in the first log lines.
  const { fulfillCostStroops, minBalanceStroops, unpaidBudgetStroops, allowlist } = feeGuardOptions;
  log.info(`Fee guard spend ledger: ${spendLedger.describe()}`);
  let feeToken: string | null = null;
  try {
    feeToken = await withRetry("read_fee_token", () => readFeeToken(feeGuardServer));
  } catch (err) {
    log.warn(`Could not read contract FeeToken (${err instanceof Error ? err.message : err}).`);
  }
  if (feeToken === null && (NETWORK_PASSPHRASE === Networks.PUBLIC || process.env.NODE_ENV === "production")) {
    throw new Error("Could not read the contract's FeeToken; refusing to start in production (fail closed).");
  }
  if (feeToken !== null) {
    const feePolicy = feeTokenPolicyError(
      feeToken,
      NATIVE_TOKEN_ID,
      NETWORK_PASSPHRASE,
      process.env.NODE_ENV,
      Networks.PUBLIC
    );
    if (feePolicy) throw new Error(feePolicy);
  }
  try {
    const [fee, token] = await Promise.all([readFeeAmount(feeGuardServer), readFeeToken(feeGuardServer)]);
    const unpaidPosture =
      `Fee guard: unpaid budget ${formatXlm(unpaidBudgetStroops)}/hour (tx max fees, all instances) + ` +
      `${allowlist.size} allowlisted requester(s), balance floor ${formatXlm(minBalanceStroops)}.`;
    if (token !== NATIVE_TOKEN_ID) {
      log.warn(
        `Contract FeeToken ${token} is not native XLM (${NATIVE_TOKEN_ID}). The worker cannot price it, ` +
          `so EVERY request is treated as unpaid. ${unpaidPosture}`
      );
    } else if (fee < fulfillCostStroops) {
      log.warn(
        `Contract FeeAmount (${fee} stroops) is below the fulfill cost (${fulfillCostStroops} stroops): ` +
          `requests do not pay for themselves. ${unpaidPosture}`
      );
    } else {
      log.info(`Contract FeeAmount ${fee} stroops (XLM) covers the fulfill cost; balance floor ${formatXlm(minBalanceStroops)}.`);
    }
  } catch (err) {
    log.warn(`Could not read contract FeeAmount/FeeToken at startup (${err instanceof Error ? err.message : err}); treating requests as unpaid.`);
  }

  // Start health server on all instances (primary + standby)
  startHealthServer();

  // Start leader election
  // Only the leader runs the event listener and submits transactions
  startLeaderElection(onBecomeLeader, onLoseLeadership);
}

// ─── Run ────────────────────────────────────────────────────────────────────

main().catch((err) => {
  log.error(`Fatal error: ${err instanceof Error ? err.message : err}`);
  if (err instanceof Error && err.stack) {
    log.error(err.stack);
  }
  process.exit(1);
});
