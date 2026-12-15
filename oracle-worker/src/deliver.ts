/**
 * deliver.ts — best-effort `deliver(request_id)` after a callback request has
 * been fulfilled.
 *
 * In V2 `fulfill()` never runs consumer code. The callback runs in a separate
 * `deliver()` transaction that anyone may send. The worker sends one attempt
 * as a courtesy, and only if:
 *   - the request still has a pending callback,
 *   - simulation succeeds (a failing `on_vrf` is the consumer's problem: the
 *     result is final and readable with `get_beta()` either way),
 *   - the simulation asks for NO authorization at all (see below),
 *   - the simulated cost stays within the resource guard and
 *     DELIVER_MAX_RESOURCE_FEE_STROOPS (the oracle pays for this transaction,
 *     and the consumer controls what `on_vrf` costs), and
 *   - the worker is still the leader and the account stays above its balance
 *     floor right before signing.
 *
 * Why no authorization: `deliver()` itself needs none, but `on_vrf` is
 * consumer code. If it called e.g. the XLM SAC `transfer(from = this
 * account, …)` and the simulation recorded that authorization (an RPC in
 * `record_allow_nonroot` mode, or a malicious RPC), signing the envelope would
 * authorize it with source-account credentials and drain the account. With no
 * auth entries attached, any such `require_auth()` fails on-chain instead.
 *
 * Nothing here can affect the random output, so failures are logged, never
 * retried in a loop.
 */

import { TransactionBuilder, Operation, Keypair, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { CONTRACT_ADDRESS, NETWORK_PASSPHRASE, DELIVER_INCLUSION_FEE_STROOPS } from "./config.js";
import { log } from "./utils.js";
import { pollTransaction } from "./fulfiller.js";
import {
  checkSimulatedResources,
  resourceGuardOptionsFromEnv,
  simulatedResourcesOf,
  type ResourceGuardOptions,
} from "./resourceGuard.js";

const RESOURCE_GUARD: ResourceGuardOptions = resourceGuardOptionsFromEnv();

export type DeliverOutcome =
  | { delivered: true; hash: string }
  | { delivered: false; reason: string };

export interface DeliverOptions {
  /** Inclusion fee bid, in stroops (default DELIVER_INCLUSION_FEE_STROOPS). */
  inclusionFeeStroops?: bigint;
  /** Re-checked right before signing: a worker that lost leadership must not send. */
  isLeader?: () => boolean;
  /** Balance floor check for the transaction's maximum fee, right before signing. */
  checkFunds?: (maxFeeStroops: bigint) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

/** Auth entries attached to the (single) invoke operation of a transaction. */
function attachedAuth(tx: { operations: readonly unknown[] }): readonly xdr.SorobanAuthorizationEntry[] {
  const op = tx.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] } | undefined;
  return op?.auth ?? [];
}

export async function submitDelivery(
  server: rpc.Server,
  requestId: bigint,
  signer: Keypair,
  maxResourceFeeStroops: bigint,
  opts: DeliverOptions = {}
): Promise<DeliverOutcome> {
  try {
    const inclusion = opts.inclusionFeeStroops ?? DELIVER_INCLUSION_FEE_STROOPS;
    const account = await server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, { fee: inclusion.toString(), networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(
        Operation.invokeContractFunction({
          contract: CONTRACT_ADDRESS,
          function: "deliver",
          args: [nativeToScVal(requestId, { type: "u64" })],
        })
      )
      .setTimeout(60)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      return { delivered: false, reason: `simulation failed (consumer callback): ${sim.error}` };
    }
    if (!rpc.Api.isSimulationSuccess(sim)) {
      return { delivered: false, reason: "simulation requires a state restore" };
    }
    const requested = sim.result?.auth?.length ?? 0;
    if (requested > 0) {
      return {
        delivered: false,
        reason:
          `refusing to sign: the simulation asks for ${requested} authorization(s), ` +
          `but deliver() needs none (the consumer's on_vrf wants this account's authorization)`,
      };
    }
    const prepared = rpc.assembleTransaction(tx, sim).build();
    if (attachedAuth(prepared).length > 0) {
      return { delivered: false, reason: "refusing to sign: the assembled transaction carries authorization entries" };
    }
    const resources = simulatedResourcesOf(sim, BigInt(prepared.fee));
    const bounded = checkSimulatedResources(resources, RESOURCE_GUARD);
    if (!bounded.ok) return { delivered: false, reason: bounded.reason };
    if (resources.resourceFeeStroops > maxResourceFeeStroops) {
      return {
        delivered: false,
        reason:
          `resource fee ${resources.resourceFeeStroops} stroops exceeds ` +
          `DELIVER_MAX_RESOURCE_FEE_STROOPS=${maxResourceFeeStroops}`,
      };
    }
    const maxFee = BigInt(prepared.fee);
    if (maxFee > inclusion + maxResourceFeeStroops) {
      return {
        delivered: false,
        reason: `total fee ${maxFee} stroops exceeds the deliver cap of ${inclusion + maxResourceFeeStroops}`,
      };
    }
    if (opts.checkFunds) {
      const funds = await opts.checkFunds(maxFee);
      if (!funds.ok) return { delivered: false, reason: funds.reason };
    }
    if (opts.isLeader && !opts.isLeader()) {
      return { delivered: false, reason: "leadership lost before signing" };
    }

    prepared.sign(signer);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      return { delivered: false, reason: `send status ${sent.status}` };
    }
    const final = await pollTransaction(server, sent.hash);
    if (final.applied === "failed") return { delivered: false, reason: `transaction ${sent.hash} failed` };
    return { delivered: true, hash: sent.hash };
  } catch (err) {
    return { delivered: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Log-only wrapper used by the request pipeline. */
export async function deliverBestEffort(
  server: rpc.Server,
  requestId: bigint,
  signer: Keypair,
  maxResourceFeeStroops: bigint,
  opts: DeliverOptions = {}
): Promise<void> {
  const out = await submitDelivery(server, requestId, signer, maxResourceFeeStroops, opts);
  if (out.delivered) {
    log.success(`  Callback delivered for request ${requestId}: ${out.hash}`);
  } else {
    log.warn(
      `  Callback for request ${requestId} not delivered (${out.reason}). The result is final; ` +
        `anyone (e.g. the consumer) can call deliver(${requestId}).`
    );
  }
}
