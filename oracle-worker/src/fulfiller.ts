/**
 * fulfiller.ts — Build and submit fulfill() transactions to the VRF contract
 *
 * Constructs the Soroban contract invocation with the VRF proof,
 * simulates it, signs, and submits with retry logic.
 */

import {
  Account,
  TransactionBuilder,
  Operation,
  Address,
  Keypair,
  authorizeEntry,
  nativeToScVal,
  xdr,
  rpc,
} from "@stellar/stellar-sdk";
import {
  CONTRACT_ADDRESS,
  NETWORK_PASSPHRASE,
  TX_FEE,
  MAX_RETRIES,
} from "./config.js";
import { log, sleep, bytesToHex } from "./utils.js";
import type { VrfProofData } from "./vrf.js";
import {
  checkSimulatedResources,
  resourceGuardOptionsFromEnv,
  simulatedResourcesOf,
  type ResourceGuardOptions,
} from "./resourceGuard.js";
import {
  FulfillTerminalError,
  classifyFulfillError,
  failureError,
  isNonRetryable,
  isPreInclusionRejection,
} from "./fulfillErrors.js";
import type { SendOutcome } from "./feeGuard.js";

/**
 * How long an operator authorization signed for a channel-sourced fulfill()
 * stays valid, in ledgers (~2 min). The transaction is sent right away; this
 * only bounds how long a signed entry could be replayed by whoever saw it, and
 * a replay could do nothing but fulfill that same request with that same proof.
 */
const AUTH_VALID_LEDGERS = 24;

/** The one invocation the operator ever authorizes for a channel: this exact fulfill() call, nothing nested. */
export function expectedFulfillInvocation(requestId: bigint, proofScVal: xdr.ScVal): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(CONTRACT_ADDRESS).toScAddress(),
        functionName: "fulfill",
        args: [nativeToScVal(requestId, { type: "u64" }), proofScVal],
      })
    ),
    subInvocations: [],
  });
}

/**
 * Sign the operator's authorization for a fulfill() sent by a channel account.
 *
 * The entries come from an RPC simulation, and the operator's signature is
 * what the contract trusts, so nothing from the RPC is signed on faith: there
 * must be exactly one entry, it must be for the operator's own address, and
 * its invocation must be byte-for-byte the fulfill() call this worker built
 * (same contract, same request id, same proof, no sub-invocations). Anything
 * else (for example an entry that would authorize a token transfer) is
 * refused. Exported for tests.
 */
export async function signOperatorAuth(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  operator: Keypair,
  validUntilLedger: number,
  requestId: bigint,
  proofScVal: xdr.ScVal,
  networkPassphrase: string = NETWORK_PASSPHRASE
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const refuse = (why: string) =>
    new FulfillTerminalError(`refusing to sign the operator authorization for fulfill(${requestId}): ${why}`, "unexpected_auth_entry", false);
  if (entries.length !== 1) throw refuse(`expected exactly 1 auth entry, the simulation returned ${entries.length}`);
  const entry = entries[0];
  // stellar-sdk v17 XDR objects are plain data.
  const creds = entry.credentials as unknown as {
    type: string;
    address?: { address: xdr.ScAddress };
    addressV2?: { address: xdr.ScAddress };
  };
  const addr =
    creds.type === "sorobanCredentialsAddress" ? creds.address : creds.type === "sorobanCredentialsAddressV2" ? creds.addressV2 : undefined;
  if (!addr) throw refuse(`unsupported credential type ${creds.type}`);
  const who = Address.fromScAddress(addr.address).toString();
  if (who !== operator.publicKey()) throw refuse(`the entry is for ${who}, not for the operator`);
  const expected = Buffer.from(expectedFulfillInvocation(requestId, proofScVal).toXDR());
  if (!expected.equals(Buffer.from(entry.rootInvocation.toXDR()))) {
    throw refuse("the entry does not authorize exactly this fulfill() call");
  }
  return [await authorizeEntry(entry, operator, validUntilLedger, networkPassphrase)];
}

/**
 * Same rule as `signOperatorAuth`, for a fulfill() the operator sends itself:
 * its authorization rides on the envelope signature (source-account
 * credentials), so every entry the simulation returned must authorize exactly
 * this fulfill() call and nothing else. Exported for tests.
 */
export function checkSourceAccountAuth(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  requestId: bigint,
  proofScVal: xdr.ScVal
): void {
  const refuse = (why: string) =>
    new FulfillTerminalError(`refusing to sign fulfill(${requestId}): ${why}`, "unexpected_auth_entry", false);
  if (entries.length > 1) throw refuse(`expected at most 1 auth entry, the simulation returned ${entries.length}`);
  const expected = Buffer.from(expectedFulfillInvocation(requestId, proofScVal).toXDR());
  for (const entry of entries) {
    const type = (entry.credentials as unknown as { type: string }).type;
    if (type !== "sorobanCredentialsSourceAccount") throw refuse(`unexpected credential type ${type}`);
    if (!expected.equals(Buffer.from(entry.rootInvocation.toXDR()))) {
      throw refuse("the entry does not authorize exactly this fulfill() call");
    }
  }
}

/** Identifies one send, so its fee reservation can be settled by outcome. */
export interface SentTx {
  hash: string;
  /** Tx `maxTime` (ms): once a later ledger closes without it, it can never land. */
  validUntilMs?: number;
}

/**
 * Result of the pre-send gate. `settle` is called exactly once per sent
 * transaction with how it ended (see feeGuard.SendOutcome).
 */
export type SendGate =
  | { ok: true; settle?: (outcome: SendOutcome, tx: SentTx) => Promise<void> }
  | { ok: false; reason: string };

// Parsed once at startup so a bad value fails fast instead of on the first request.
const RESOURCE_GUARD: ResourceGuardOptions = resourceGuardOptionsFromEnv();

/**
 * Thrown when submission is aborted on purpose (e.g. leadership lost). Callers
 * must NOT retry this — retrying is exactly what the abort is preventing.
 */
export class FulfillAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FulfillAbortedError";
  }
}

/**
 * Submit a fulfill() transaction to the VRF contract.
 *
 * @param server    - Soroban RPC server
 * @param requestId - The on-chain request ID
 * @param proof     - The complete VRF proof data
 * @param signer    - Operator account of the request's key epoch (must match
 *                    the epoch's `oracle_address`, see keys.ts)
 * @param canSubmit - Checked immediately before EVERY attempt (including
 *                    internal retries). Return false to abort — used to stop a
 *                    node that lost leadership mid-retry from submitting.
 * @param beforeSend - Called with the assembled transaction's maximum fee
 *                    (stroops) and a unique send id (the tx hash) immediately
 *                    before EVERY `sendTransaction()`. Returning `{ ok: false }`
 *                    aborts without sending. This is where the fee guard
 *                    reserves spend, so retries count too. The returned
 *                    `settle` is told how that send ended:
 *                    `not_included` (sendTransaction ERROR / TRY_AGAIN_LATER:
 *                    never entered a ledger, no fee), `success`, `failed`
 *                    (applied, fee charged) or `unknown` (no answer).
 * @param source    - Transaction source and fee payer. Defaults to `signer`.
 *                    When it is a different account (a channel, see
 *                    channels.ts), the operator's authorization travels as a
 *                    signed Soroban auth entry instead of the envelope
 *                    signature, so several fulfillments can share a ledger.
 * @returns The transaction hash on success
 */
export async function submitFulfillment(
  server: rpc.Server,
  requestId: bigint,
  proof: VrfProofData,
  signer: Keypair,
  canSubmit: () => boolean = () => true,
  beforeSend: (maxFeeStroops: bigint, sendId: string) => Promise<SendGate> = async () => ({ ok: true }),
  source: Keypair = signer
): Promise<string> {
  const viaChannel = source.publicKey() !== signer.publicKey();
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (!canSubmit()) {
      throw new FulfillAbortedError(
        `aborting fulfill(${requestId}) before attempt ${attempt}: no longer allowed to submit (leadership lost)`
      );
    }
    try {
      log.info(
        `Submitting fulfill for request ${requestId} (attempt ${attempt}/${MAX_RETRIES})…`
      );

      // 1. Build the proof struct as ScVal
      const proofScVal = buildProofScVal(proof);

      // 2. Build the transaction. Every build starts from the same sequence
      // number (build() increments the Account it is given).
      const account = await server.getAccount(source.publicKey());
      const sequence = account.sequenceNumber();
      const build = (auth?: xdr.SorobanAuthorizationEntry[]) =>
        new TransactionBuilder(new Account(source.publicKey(), sequence), {
          fee: TX_FEE,
          networkPassphrase: NETWORK_PASSPHRASE,
        })
          .addOperation(
            Operation.invokeContractFunction({
              contract: CONTRACT_ADDRESS,
              function: "fulfill",
              args: [
                // request_id: u64
                nativeToScVal(requestId, { type: "u64" }),
                // proof: BlsVrfProof struct
                proofScVal,
              ],
              ...(auth ? { auth } : {}),
            })
          )
          .setTimeout(120)
          .build();

      // 3. Simulate
      let tx = build();
      let simulated = await server.simulateTransaction(tx);
      if (viaChannel && rpc.Api.isSimulationSuccess(simulated)) {
        // The operator is not the transaction source, so its authorization is
        // an address-credential entry that it must sign. Sign exactly the
        // entries the simulation recorded for the operator, then simulate
        // again with them: that run verifies the signature and prices it.
        const validUntil = (await server.getLatestLedger()).sequence + AUTH_VALID_LEDGERS;
        const signed = await signOperatorAuth(simulated.result?.auth ?? [], signer, validUntil, requestId, proofScVal);
        tx = build(signed);
        simulated = await server.simulateTransaction(tx);
      }
      if (!viaChannel && rpc.Api.isSimulationSuccess(simulated)) {
        checkSourceAccountAuth(simulated.result?.auth ?? [], requestId, proofScVal);
      }
      if (rpc.Api.isSimulationError(simulated)) {
        // Contract panics (already fulfilled, bad proof, …) are terminal.
        throw failureError("Simulation error", simulated.error);
      }
      if (!rpc.Api.isSimulationSuccess(simulated)) {
        // Restore-needed: an archived entry. Not something retrying fixes.
        throw new FulfillTerminalError(
          `Simulation requires a state restore for fulfill(${requestId})`,
          "entry_archived",
          false
        );
      }

      // 4. Assemble, then bound the cost BEFORE signing (see resourceGuard.ts).
      const prepared = rpc.assembleTransaction(tx, simulated).build();
      const resources = simulatedResourcesOf(simulated, BigInt(prepared.fee));
      log.info(
        `  Simulated CPU: ${resources.instructions} instructions, resource fee ` +
          `${resources.resourceFeeStroops} stroops, max fee ${resources.txFeeStroops} stroops`
      );
      const bounded = checkSimulatedResources(resources, RESOURCE_GUARD);
      if (!bounded.ok) {
        throw new FulfillTerminalError(
          `refusing fulfill(${requestId}): ${bounded.reason}`,
          "resource_bound_exceeded",
          false
        );
      }

      // Last gate before money can move. `prepared.fee` is the envelope's max
      // fee (inclusion + resource fee): Stellar never charges more than this.
      if (!canSubmit()) {
        throw new FulfillAbortedError(
          `aborting fulfill(${requestId}) attempt ${attempt}: no longer allowed to submit (leadership lost)`
        );
      }
      // The hash doesn't cover signatures, so it's known before signing and is
      // a unique id for this send's fee reservation.
      const tx0 = txIdentity(prepared, requestId, attempt);
      const gate = await beforeSend(BigInt(prepared.fee), tx0.hash);
      if (!gate.ok) {
        throw new FulfillAbortedError(`aborting fulfill(${requestId}) attempt ${attempt}: ${gate.reason}`);
      }
      const settle = gate.settle ?? (async () => {});

      // beforeSend() is async (a Redis round-trip for the fee reservation), so
      // the lease may have been lost while it ran. Re-check right before
      // signing; if we abort here nothing was sent, so release the reservation.
      if (!canSubmit()) {
        await settle("not_included", tx0);
        throw new FulfillAbortedError(
          `aborting fulfill(${requestId}) attempt ${attempt}: no longer allowed to submit (leadership lost)`
        );
      }

      prepared.sign(source);

      let sent: Awaited<ReturnType<rpc.Server["sendTransaction"]>>;
      try {
        sent = await server.sendTransaction(prepared);
      } catch (err) {
        // No answer: it may or may not have reached core.
        await settle("unknown", tx0);
        throw err;
      }
      const sentTx: SentTx = { ...tx0, hash: sent.hash || tx0.hash };
      if (sent.status === "TRY_AGAIN_LATER") {
        // Not queued by core: never entered a ledger, no fee.
        await settle("not_included", sentTx);
        throw new Error(`Send TRY_AGAIN_LATER for fulfill(${requestId}) (not queued)`);
      }
      if (sent.status === "ERROR") {
        // Rejected at submission. The reservation is released only for the
        // known pre-inclusion codes in fulfillErrors.ts (tx_bad_seq,
        // tx_insufficient_fee, time bounds, …): those never enter a ledger,
        // so no fee was charged. Anything unlisted stays counted
        // (conservative) until it leaves the one-hour window.
        if (isPreInclusionRejection(sent.errorResult)) {
          await settle("not_included", sentTx);
        } else {
          log.warn(`fulfill(${requestId}) rejected with an unlisted code; keeping its fee reservation`);
          await settle("failed", sentTx);
        }
        throw failureError("Send error", sent.errorResult);
      }

      // 5. Poll for confirmation
      let outcome: SendOutcome = "unknown";
      try {
        const final = await pollTransaction(server, sentTx.hash);
        if (final.applied === "failed") {
          outcome = "failed"; // applied and failed: the fee was charged
          throw failureError(`Transaction failed: ${sentTx.hash}`, final.resultXdr);
        }
        outcome = "success";
      } finally {
        await settle(outcome, sentTx);
      }

      log.success(
        `Request ${requestId} fulfilled! TX: ${sentTx.hash}`
      );

      return sentTx.hash;
    } catch (err: unknown) {
      if (isNonRetryable(err)) throw err; // deliberate abort or deterministic failure
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(
        `Fulfill attempt ${attempt} failed for request ${requestId}: ${errMsg}`
      );
      const cls = classifyFulfillError(err);
      if (cls.kind === "terminal") {
        throw new FulfillTerminalError(errMsg, cls.reason, cls.settled);
      }

      if (attempt < MAX_RETRIES) {
        const backoff = Math.min(2000 * 2 ** (attempt - 1), 15_000);
        log.info(`Retrying in ${backoff}ms…`);
        await sleep(backoff);
      } else {
        throw new Error(
          `Failed to fulfill request ${requestId} after ${MAX_RETRIES} attempts: ${errMsg}`
        );
      }
    }
  }

  throw new Error(`Unreachable: fulfill retry loop exhausted`);
}

/**
 * Build the BlsVrfProof struct as an ScVal (Soroban struct). Map keys must be
 * in ascending order, as the host requires for contracttype structs.
 */
export function buildProofScVal(proof: VrfProofData): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("alpha_seed"),
      val: nativeToScVal(proof.alphaSeed, { type: "bytes" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("beta_output"),
      val: nativeToScVal(proof.betaOutput, { type: "bytes" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("drand_round"),
      val: nativeToScVal(proof.drandRound, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("drand_signature"),
      val: nativeToScVal(proof.drandSignature, { type: "bytes" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("gamma_point"),
      val: nativeToScVal(proof.gammaPoint, { type: "bytes" }),
    }),
  ]);
}

/** Hash and validity window of an assembled tx (test doubles may lack both). */
function txIdentity(prepared: unknown, requestId: bigint, attempt: number): SentTx {
  const p = prepared as { hash?: () => Uint8Array; timeBounds?: { maxTime?: string } };
  let hash: string;
  try {
    hash = p.hash ? Buffer.from(p.hash()).toString("hex") : "";
  } catch {
    hash = "";
  }
  if (!hash) hash = `req${requestId}-a${attempt}-${Date.now()}`;
  const maxTime = Number(p.timeBounds?.maxTime ?? 0);
  return { hash, validUntilMs: maxTime > 0 ? maxTime * 1000 : undefined };
}

/**
 * Poll for transaction confirmation with timeout. Resolves once the tx is in
 * a ledger (`success` or `failed`); throws only when there is no answer
 * (timeout or RPC error), i.e. the outcome is unknown.
 */
export async function pollTransaction(
  server: rpc.Server,
  hash: string,
  maxWaitMs = 120_000
): Promise<{ applied: "success" } | { applied: "failed"; resultXdr: unknown }> {
  const start = Date.now();
  process.stdout.write("  Confirming");

  while (Date.now() - start < maxWaitMs) {
    await sleep(2000);
    const status = await server.getTransaction(hash);

    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      process.stdout.write(" ✔\n");
      return { applied: "success" };
    }

    if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
      process.stdout.write(" ✖\n");
      // Applied and failed (fee charged). The result code says whether a
      // retry could ever succeed, e.g. a trapping callback never will.
      return { applied: "failed", resultXdr: (status as any).resultXdr };
    }

    process.stdout.write(".");
  }

  process.stdout.write(" timeout\n");
  throw new Error(`Transaction confirmation timeout: ${hash}`);
}
