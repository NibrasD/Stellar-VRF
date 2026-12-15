/**
 * stellar-vrf-sdk — JavaScript/TypeScript SDK for the Stellar VRF Oracle
 *
 * Usage:
 *   import { VrfClient, Networks } from "stellar-vrf-sdk";
 *
 *   const client = new VrfClient({
 *     contractId: "C...",
 *     rpcUrl: "https://soroban-testnet.stellar.org",
 *     networkPassphrase: Networks.TESTNET,
 *     keypair: Keypair.fromSecret("S..."),
 *   });
 *
 *   const requestId = await client.request(contextBytes);
 *   const proof = await client.waitForFulfillment(requestId);
 *   const roll = await client.deriveRandomInRange(requestId, 1n, 6n);
 */

import {
  Keypair,
  Networks as StellarNetworks,
  TransactionBuilder,
  Operation,
  Address,
  nativeToScVal,
  scValToNative,
  xdr,
  rpc,
  hash as sha256,
} from "@stellar/stellar-sdk";

// ── Types ────────────────────────────────────────────────────────────────────

export interface VrfClientConfig {
  contractId: string;
  rpcUrl: string;
  networkPassphrase: string;
  keypair: Keypair;
  /** Inclusion fee bid, in stroops (default "1000000"). */
  maxFee?: string;
  /**
   * Upper bound on the whole transaction fee (inclusion bid plus the resource
   * fee the simulation asks for), in stroops. The client refuses to sign
   * above it. Default "5000000" (0.5 XLM).
   */
  maxTotalFee?: string;
  /**
   * Allow a plain `http://` RPC URL to a non-loopback host. Off by default: the
   * client signs and submits transactions, and a plaintext RPC can be
   * tampered with in transit (e.g. fake simulation results). `http://` to
   * `localhost` / `127.0.0.1` / `::1` (a local node) is always allowed.
   */
  allowHttp?: boolean;
}

/** XDR of `contract.fn(args)` as an authorized invocation with the given sub-invocations. */
function contractCall(
  contractId: string,
  fn: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = []
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args })
    ),
    subInvocations,
  });
}

/**
 * Throw unless every authorization entry is one the VRF call `fn(args)`
 * needs from `signer`:
 *  - `deliver`: none at all (it runs the consumer's `on_vrf`);
 *  - `request`: exactly `request(args)`, optionally with one fee-token
 *    `transfer(signer, contract, amount)` under it;
 *  - anything else: exactly `fn(args)` with nothing under it.
 * Exported for tests.
 */
export function checkAuthEntries(
  fn: string,
  contractId: string,
  args: xdr.ScVal[],
  signer: string,
  entries: readonly xdr.SorobanAuthorizationEntry[]
): void {
  const refuse = (why: string) => new Error(`${fn}: refusing to sign: ${why}`);
  if (fn === "deliver" && entries.length > 0) {
    throw refuse(`deliver() needs no authorization, the simulation asks for ${entries.length} (consumer on_vrf)`);
  }
  if (entries.length > 1) throw refuse(`expected at most 1 authorization entry, got ${entries.length}`);
  for (const entry of entries) {
    const root = entry.rootInvocation;
    const bare = new xdr.SorobanAuthorizedInvocation({ function: root.function, subInvocations: [] });
    if (!Buffer.from(bare.toXDR()).equals(Buffer.from(contractCall(contractId, fn, args).toXDR()))) {
      throw refuse("the authorization is not for exactly this call");
    }
    const subs = root.subInvocations;
    if (subs.length === 0) continue;
    if (fn !== "request" || subs.length !== 1) throw refuse("unexpected nested authorization");
    const sub = subs[0];
    const f = sub.function as unknown as { contractFn?: { functionName: unknown; args: xdr.ScVal[] } };
    const call = f.contractFn;
    if (!call || String(call.functionName) !== "transfer" || sub.subInvocations.length !== 0 || call.args.length !== 3) {
      throw refuse("the nested authorization is not a single fee transfer");
    }
    const from = Address.fromScVal(call.args[0]).toString();
    const to = Address.fromScVal(call.args[1]).toString();
    if (from !== signer || to !== contractId) {
      throw refuse("the nested fee transfer is not from this account to the VRF contract");
    }
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Validate the RPC URL: HTTPS required, except `http://` to loopback or with
 * an explicit `allowHttp: true`. Returns the `allowHttp` flag for rpc.Server.
 */
export function checkRpcUrl(rpcUrl: string, allowHttp = false): boolean {
  let u: URL;
  try {
    u = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid rpcUrl: ${rpcUrl}`);
  }
  if (u.protocol === "https:") return false;
  if (u.protocol !== "http:") {
    throw new Error(`rpcUrl must use https:// (got ${u.protocol})`);
  }
  if (LOOPBACK_HOSTS.has(u.hostname) || allowHttp) return true;
  throw new Error(
    `rpcUrl uses plaintext http:// to ${u.hostname}. Use https://, or pass ` +
      `allowHttp: true if you really mean it (a local/test node only).`
  );
}

export interface VrfProof {
  requestId: bigint;
  alphaSeed: Uint8Array;    // 32 bytes
  gammaPoint: Uint8Array;   // 96 bytes (G1 point)
  betaOutput: Uint8Array;   // 32 bytes (the random output)
  drandRound: bigint;
  drandSignature: Uint8Array; // 96 bytes
}

export interface VrfRequestOptions {
  callbackContract?: string;
  callbackFn?: string;
}

// ── Client ───────────────────────────────────────────────────────────────────

export class VrfClient {
  private server: rpc.Server;
  private config: Required<VrfClientConfig>;

  constructor(config: VrfClientConfig) {
    this.config = { maxFee: "1000000", maxTotalFee: "5000000", allowHttp: false, ...config };
    const allowHttp = checkRpcUrl(config.rpcUrl, this.config.allowHttp);
    this.server = new rpc.Server(config.rpcUrl, { allowHttp });
  }

  /**
   * Submit a VRF randomness request.
   * @param context  Arbitrary bytes used as entropy input
   * @param options  Optional callback contract + function
   * @returns        The request ID assigned by the contract
   */
  async request(context: Uint8Array, options?: VrfRequestOptions): Promise<bigint> {
    const requester = this.config.keypair.publicKey();

    // Validate: callbackContract and callbackFn must both be provided, or both absent.
    const hasContract = !!options?.callbackContract;
    const hasFn = !!options?.callbackFn;
    if (hasContract !== hasFn) {
      throw new Error(
        `VrfRequestOptions: "callbackContract" and "callbackFn" must be provided together. ` +
          `Got callbackContract=${JSON.stringify(options?.callbackContract)}, ` +
          `callbackFn=${JSON.stringify(options?.callbackFn)}.`
      );
    }

    // The contract delivers a callback only to the requester itself, and only
    // if the requester is a contract. This client always requests as its
    // keypair's account, so a callback requested here could never be
    // delivered (the contract refuses it: CallbackNotContract). A contract
    // that wants a callback calls `request_with_callback` itself.
    if (hasContract) {
      throw new Error(
        "VrfRequestOptions.callbackContract is not supported from an account: the VRF contract only " +
          "delivers callbacks to a requester that is a contract. Call request_with_callback from your " +
          "contract (see consumer-example), or use request() and read the result with getBeta()."
      );
    }

    const fnName = "request";

    const args: xdr.ScVal[] = [
      nativeToScVal(context instanceof Uint8Array ? context : new Uint8Array(context), { type: "bytes" }),
      new Address(requester).toScVal(),
    ];


    const txResult = await this.submitTx(fnName, args);
    // Return value is the u64 request ID. Use the SDK's `returnValue` accessor
    // rather than reaching into `resultMetaXdr.v3()`: the meta union arm varies
    // by protocol version (v3 under Protocol 21/22, v4 under Protocol 23), so
    // hard-coding `.v3()` throws "Bad union switch" on current networks.
    const retval = txResult.returnValue;
    if (retval) {
      const native = scValToNative(retval);
      return BigInt(native as string | number | bigint);
    }
    throw new Error("No return value from request()");
  }

  /**
   * Run the registered `on_vrf` callback of a fulfilled request. Anyone may
   * call it; the result is already final, so delivery cannot change it. Fails
   * (and can be retried) if the consumer's `on_vrf` fails.
   */
  async deliver(requestId: bigint): Promise<string> {
    const res = await this.submitTx("deliver", [nativeToScVal(requestId, { type: "u64" })]);
    return res.txHash;
  }

  /**
   * Refund the fee of an unfulfilled request to its requester. The requester
   * may call after `timeout_rounds()` past the bound round; anyone may after
   * `expiry_rounds()`. Do not request new randomness for the same event after
   * a refund: that would let whoever withheld the result re-roll it.
   */
  async timeoutRefund(requestId: bigint): Promise<string> {
    const res = await this.submitTx("timeout_refund", [nativeToScVal(requestId, { type: "u64" })]);
    return res.txHash;
  }

  /**
   * Immediate refund of an unfulfilled request whose key epoch was revoked.
   * Anyone may call; the fee goes back to the requester.
   */
  async emergencyRefund(requestId: bigint): Promise<string> {
    const res = await this.submitTx("emergency_refund", [nativeToScVal(requestId, { type: "u64" })]);
    return res.txHash;
  }

  /**
   * The fee a new request pays: the token contract and the amount in its
   * smallest unit (stroops for native XLM). The admin can change the amount,
   * never above `getMaxFee()`, and only after a timelock (`pendingFeeChange()`
   * shows a change that is on its way). A request always pays out, or gets
   * back, exactly the amount it escrowed.
   */
  async getFee(): Promise<{ token: string; amount: bigint }> {
    const r = (await this.simulate("fee", [])) as [string, bigint | number | string];
    return { token: String(r[0]), amount: BigInt(r[1]) };
  }

  /** The largest fee the admin can ever set (fixed at deployment). */
  async getMaxFee(): Promise<bigint> {
    return BigInt((await this.simulate("max_fee", [])) as bigint | number | string);
  }

  /** A fee change that was proposed and not yet executed, if any. */
  async pendingFeeChange(): Promise<{ newFeeAmount: bigint; executeAfter: Date } | null> {
    const r = (await this.simulate("pending_fee_change", [])) as
      | { new_fee_amount: bigint | number | string; execute_after: bigint | number | string }
      | null
      | undefined;
    return r ? { newFeeAmount: BigInt(r.new_fee_amount), executeAfter: new Date(Number(r.execute_after) * 1000) } : null;
  }

  /** Key epoch the request is bound to (V2). */
  async getRequestEpoch(requestId: bigint): Promise<number> {
    const r = await this.simulate("request_epoch", [nativeToScVal(requestId, { type: "u64" })]);
    return Number(r as number);
  }

  /** The callback still waiting for `deliver()`, if any (V2). */
  async pendingCallback(requestId: bigint): Promise<string | null> {
    const r = (await this.simulate("callback_of", [nativeToScVal(requestId, { type: "u64" })])) as
      | [string, string]
      | null;
    return r ? String(r[0]) : null;
  }

  /**
   * Check if a request has been fulfilled.
   */
  async isFulfilled(requestId: bigint): Promise<boolean> {
    const result = await this.simulate("is_fulfilled", [
      nativeToScVal(requestId, { type: "u64" }),
    ]);
    return result === true;
  }

  /**
   * Check if a request has been refunded.
   */
  async isRefunded(requestId: bigint): Promise<boolean> {
    const result = await this.simulate("is_refunded", [
      nativeToScVal(requestId, { type: "u64" }),
    ]);
    return result === true;
  }

  /**
   * Retrieve the VRF proof for a fulfilled request.
   */
  async getProof(requestId: bigint): Promise<VrfProof | null> {
    try {
      const raw = await this.simulate("get_proof", [
        nativeToScVal(requestId, { type: "u64" }),
      ]);
      return this.parseProofFromNative(requestId, raw);
    } catch (e) {
      // Only "the proof is not stored" means null. Network and other errors propagate.
      if (e instanceof VrfContractError && e.errorName === "ProofNotFound") return null;
      throw e;
    }
  }

  /**
   * Derive a verifiable random number in the inclusive range [min, max]
   * using the contract's `derive_random_in_range(request_id, max)`, which
   * returns an **exactly** uniform value in [0, max) (rejection sampling, no
   * modulo bias). We request a span of (max - min + 1) and shift by `min`.
   * Equals `min + deriveRangeFromBeta(beta, requestId, span)` offline.
   *
   * There is no caller-chosen context: a value picked after the result is
   * known would allow grinding. Bind application data at `request()` time, or
   * use `deriveRangeForDomain()` with a **fixed** domain.
   *
   * Range limit: the contract takes an exclusive u64 bound, so `[min, max]` must
   * lie within u64 and contain at most 2^64 - 1 values.
   */
  async deriveRandomInRange(requestId: bigint, min: bigint, max: bigint): Promise<bigint> {
    const span = inclusiveSpan(min, max);
    const result = await this.simulate("derive_random_in_range", [
      nativeToScVal(requestId, { type: "u64" }),
      nativeToScVal(span, { type: "u64" }),
    ]);
    return shiftIntoRange(BigInt(result as string | number | bigint), min, span);
  }

  /**
   * Like `deriveRandomInRange()`, plus a short domain separator so one request
   * can feed several independent draws.
   *
   * **The domain MUST be fixed before fulfillment** (a constant, or a value
   * committed before `request()`). Whoever can pick it after the randomness is
   * public can try many domains and keep the best result. At most
   * `MAX_DERIVE_DOMAIN_LEN` bytes.
   */
  async deriveRangeForDomain(
    requestId: bigint,
    domain: Uint8Array,
    min: bigint,
    max: bigint
  ): Promise<bigint> {
    if (domain.length > MAX_DERIVE_DOMAIN_LEN) {
      throw new Error(`domain is ${domain.length} bytes; the contract accepts at most ${MAX_DERIVE_DOMAIN_LEN}`);
    }
    const span = inclusiveSpan(min, max);
    const result = await this.simulate("derive_range_for_domain", [
      nativeToScVal(requestId, { type: "u64" }),
      nativeToScVal(domain, { type: "bytes" }),
      nativeToScVal(span, { type: "u64" }),
    ]);
    return shiftIntoRange(BigInt(result as string | number | bigint), min, span);
  }

  /** The verified 32-byte beta (`get_beta`). Survives `cleanup_proof()`. */
  async getBeta(requestId: bigint): Promise<Uint8Array> {
    const result = await this.simulate("get_beta", [nativeToScVal(requestId, { type: "u64" })]);
    return fixedBytes(result, 32, "beta");
  }

  /**
   * Wait until a request is fulfilled, polling every intervalMs.
   *
   * Returns a VrfProof if the proof is still in storage, or a synthetic proof
   * containing only `betaOutput` and `requestId` if `cleanup_proof()` was
   * called (proof removed from storage, but `beta` is kept).  Throws if the
   * request is not fulfilled within `timeoutMs`.
   */
  async waitForFulfillment(
    requestId: bigint,
    timeoutMs = 120_000,
    intervalMs = 3_000
  ): Promise<VrfProof> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isFulfilled(requestId)) {
        const proof = await this.getProof(requestId);
        if (proof) return proof;
        // getProof() returns null when cleanup_proof() has been called.
        // The full proof is gone but beta is kept; fall back to getBeta().
        try {
          const beta = await this.getBeta(requestId);
          // Return a minimal proof indicating fulfilled-but-cleaned state.
          return {
            requestId,
            alphaSeed: new Uint8Array(32),
            gammaPoint: new Uint8Array(96),
            betaOutput: beta,
            drandRound: 0n,
            drandSignature: new Uint8Array(96),
          };
        } catch (e) {
          if (!(e instanceof VrfContractError)) throw e; // network error: not "expired"
          // beta is gone too (Soroban TTL expired); report as not-found.
          throw new Error(
            `VRF request ${requestId} was fulfilled but all storage entries have expired. ` +
              `Read the result from the fulfill event or re-extend TTL before it expires.`
          );
        }
      }
      await sleep(intervalMs);
    }
    throw new Error(`VRF request ${requestId} not fulfilled within ${timeoutMs}ms`);
  }

  /**
   * Poll for new VRF request events from the contract.
   * @param startLedger  Starting ledger sequence number
   * @param limit        Max events to return (default 50)
   */
  async getRequestEvents(startLedger: number, limit = 50) {
    const response = await this.server.getEvents({
      filters: [{
        type: "contract",
        contractIds: [this.config.contractId],
        topics: [[xdr.ScVal.scvSymbol("request").toXDR("base64")]],
      }],
      startLedger,
      limit,
    });
    return (response.events || []).map((e) => {
      const native = scValToNative(e.value) as unknown[];
      const isV2 = Array.isArray(native) && native.length >= 4;
      const epochId = isV2 ? Number(native[2]) : 1;
      const requiredRound = isV2 ? BigInt(native[3] as any) : BigInt(native[2] as any);
      return {
        requestId: BigInt(native[0] as any),
        requester: String(native[1]),
        epochId,
        requiredRound,
        ledger: e.ledger,
        pagingToken: (e as any).pagingToken ?? "",
      };
    });
  }

  /**
   * Poll for fulfill events from the contract.
   */
  async getFulfillEvents(startLedger: number, limit = 50) {
    const response = await this.server.getEvents({
      filters: [{
        type: "contract",
        contractIds: [this.config.contractId],
        topics: [[xdr.ScVal.scvSymbol("fulfill").toXDR("base64")]],
      }],
      startLedger,
      limit,
    });
    return (response.events || []).map((e) => {
      const native = scValToNative(e.value) as unknown[];
      return {
        requestId: BigInt(native[0] as bigint),
        betaOutput: fixedBytes(native[1], 32, "fulfill event beta"),
        // V2: (request_id, beta, epoch_id)
        epochId: native.length >= 3 ? Number(native[2]) : 1,
        ledger: e.ledger,
      };
    });
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /** Run a read-only simulate call and return the native JS value */
  private async simulate(fnName: string, args: xdr.ScVal[]): Promise<unknown> {
    const account = await this.server.getAccount(this.config.keypair.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: this.config.maxFee,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(Operation.invokeContractFunction({
        contract: this.config.contractId,
        function: fnName,
        args,
      }))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw toContractError(fnName, typeof sim.error === "string" ? sim.error : JSON.stringify(sim.error));
    }
    const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    if (!retval) return null;
    return scValToNative(retval);
  }

  /** Build, simulate, sign, and submit a state-changing transaction */
  private async submitTx(
    fnName: string,
    args: xdr.ScVal[]
  ): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
    const account = await this.server.getAccount(this.config.keypair.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: this.config.maxFee,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(Operation.invokeContractFunction({
        contract: this.config.contractId,
        function: fnName,
        args,
      }))
      .setTimeout(120)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw toContractError(fnName, typeof sim.error === "string" ? sim.error : JSON.stringify(sim.error));
    }

    // Nothing from the RPC is signed on faith. The envelope signature also
    // authorizes every source-account auth entry, and `deliver()` runs
    // consumer code, so only the authorizations this call needs may pass.
    checkAuthEntries(fnName, this.config.contractId, args, this.config.keypair.publicKey(), sim.result?.auth ?? []);
    const prepared = rpc.assembleTransaction(tx, sim).build();
    const attached = (prepared.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] }).auth ?? [];
    checkAuthEntries(fnName, this.config.contractId, args, this.config.keypair.publicKey(), attached);
    const totalFee = BigInt(prepared.fee);
    if (totalFee > BigInt(this.config.maxTotalFee)) {
      throw new Error(
        `${fnName}: transaction fee ${totalFee} stroops exceeds maxTotalFee ${this.config.maxTotalFee}; not signing`
      );
    }
    prepared.sign(this.config.keypair);

    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === "ERROR") {
      throw new Error(`Send error: ${JSON.stringify(sent.errorResult)}`);
    }

    // Poll for confirmation
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return result as rpc.Api.GetSuccessfulTransactionResponse;
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction ${sent.hash} failed on-chain`);
      }
    }
    throw new Error(`Timeout waiting for transaction ${sent.hash}`);
  }

  /**
   * Parse the native JS object returned by get_proof() into a VrfProof.
   * The contract returns a BlsVrfProof struct which scValToNative converts
   * to a plain object: { alpha_seed, beta_output, drand_round, drand_signature, gamma_point }.
   * (V2 no longer stores the BLS public key in the proof: it belongs to the
   * request's key epoch, see `getRequestEpoch()`.)
   */
  private parseProofFromNative(requestId: bigint, raw: unknown): VrfProof {
    const obj = raw as Record<string, unknown>;
    return {
      requestId,
      alphaSeed: fixedBytes(obj["alpha_seed"], 32, "alpha_seed"),
      gammaPoint: fixedBytes(obj["gamma_point"], 96, "gamma_point"),
      betaOutput: fixedBytes(obj["beta_output"], 32, "beta_output"),
      drandRound: BigInt(obj["drand_round"] as string | number | bigint),
      drandSignature: fixedBytes(obj["drand_signature"], 96, "drand_signature"),
    };
  }
}

// ── Utilities ────────────────────────────────────────────────────────────────

function toUint8Array(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return new Uint8Array(v as number[]);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  // scValToNative may return Buffer-like objects (which are Uint8Array subclasses)
  if (typeof v === "object" && v !== null && "length" in v) {
    return new Uint8Array(v as ArrayLike<number>);
  }
  throw new Error(`Cannot convert ${typeof v} to Uint8Array`);
}

/** Convert to bytes and require exactly `len` of them (fixed-size contract fields). */
function fixedBytes(v: unknown, len: number, field: string): Uint8Array {
  const b = toUint8Array(v);
  if (b.length !== len) {
    throw new Error(`RPC returned ${b.length} bytes for ${field}; expected exactly ${len}`);
  }
  return b;
}

/**
 * Map a contract result in [0, span) onto [min, min + span). The contract only
 * returns values below `span`; anything else is a wrong RPC answer and is
 * refused instead of being shifted out of the caller's range.
 */
export function shiftIntoRange(value: bigint, min: bigint, span: bigint): bigint {
  if (value < 0n || value >= span) {
    throw new Error(`RPC returned an out-of-range value ${value} (expected 0 <= value < ${span})`);
  }
  return min + value;
}

// ── Offline derivation (byte-for-byte identical to the contract) ─────────────

// ─── Contract errors ───────────────────────────────────────────────────────

/**
 * The VRF contract's typed errors. On-chain a refused call shows as
 * `Error(Contract, #N)`; this table gives N a name and an explanation. The
 * numbers are the `Error` enum of the contract, which is immutable.
 */
export const VRF_CONTRACT_ERRORS: Readonly<Record<number, { name: string; message: string }>> = {
  1001: { name: "NotAdmin", message: "The caller is not the contract admin." },
  1002: { name: "AdminIsOperator", message: "The admin and the oracle operator must be different addresses." },
  1003: { name: "TimelockBelowMinimum", message: "A timelock is below the contract's minimum." },
  1004: { name: "InvalidDrandPeriod", message: "The drand period must be greater than zero." },
  1005: { name: "RoundOffsetBelowMinimum", message: "The round offset is below the contract's minimum." },
  1006: { name: "FeeOutOfRange", message: "The fee is negative or above the maximum fixed at deployment." },
  1007: { name: "KeyIsInfinity", message: "A BLS public key is the point at infinity." },
  1008: { name: "KeyIsGenerator", message: "A BLS public key is the G2 generator." },
  1009: { name: "KeyNotInSubgroup", message: "A BLS public key is not in the G2 subgroup." },
  1010: { name: "OracleKeyEqualsDrandKey", message: "The oracle key must differ from the drand key." },
  1011: { name: "RoundOffsetAboveMaximum", message: "The round offset is above the contract's maximum." },
  1012: { name: "TimelockAboveMaximum", message: "A timelock is above the contract's maximum." },
  1013: { name: "InvalidDrandGenesis", message: "The drand genesis time is in the future." },
  1020: { name: "CallbackFnNotOnVrf", message: "The callback function must be 'on_vrf'." },
  1021: { name: "CallbackNotRequester", message: "The callback contract must be the requester." },
  1022: { name: "ContextTooLong", message: "The context is longer than 1024 bytes." },
  1023: { name: "EpochNotActive", message: "The oracle's active key epoch is revoked; new requests are refused until a key rotation executes." },
  1024: { name: "CallbackNotContract", message: "A callback can only be delivered to a contract, not to an account. Call request_with_callback from your contract." },
  1030: { name: "RequestNotFound", message: "No request with this id exists." },
  1031: { name: "AlreadyFulfilled", message: "The request is already fulfilled." },
  1032: { name: "AlreadyRefunded", message: "The request was refunded." },
  1033: { name: "NotFulfilled", message: "The request is not fulfilled yet." },
  1040: { name: "EpochRevoked", message: "The request's key epoch is revoked; the request can only be refunded (emergency_refund)." },
  1041: { name: "RoundMismatch", message: "The proof is for a different drand round than the one bound to the request." },
  1042: { name: "FulfillmentWindowClosed", message: "The fulfillment deadline has passed; the request can only be refunded." },
  1043: { name: "DrandSignatureInvalid", message: "The drand signature does not verify." },
  1044: { name: "AlphaMismatch", message: "The proof's alpha does not match the request." },
  1045: { name: "VrfProofInvalid", message: "The VRF proof does not verify against the request's oracle key." },
  1046: { name: "BetaMismatch", message: "The proof's beta does not match its gamma." },
  1050: { name: "NoPendingCallback", message: "The request has no callback waiting for delivery (none was registered, or it was already delivered)." },
  1051: { name: "ProofNotFound", message: "The request is fulfilled but its proof was removed by cleanup_proof. get_beta still works." },
  1052: { name: "CallbackNotDelivered", message: "The callback has not been delivered yet." },
  1053: { name: "NotRequesterOrOperator", message: "Only the requester or the request's oracle operator may do this." },
  1054: { name: "ContextRemoved", message: "The request exists but its context was removed (by a refund or by cleanup_proof)." },
  1060: { name: "TimeoutNotReached", message: "The request is still inside its fulfillment window and cannot be refunded yet." },
  1061: { name: "EpochNotRevoked", message: "emergency_refund is only for requests of a revoked key epoch; use timeout_refund." },
  1070: { name: "RotationPending", message: "A key rotation is already pending." },
  1071: { name: "NoPendingRotation", message: "No key rotation is pending." },
  1072: { name: "TimelockNotElapsed", message: "The timelock has not elapsed yet." },
  1073: { name: "PopInvalid", message: "The BLS proof of possession does not verify." },
  1074: { name: "EpochNotFound", message: "No key epoch with this id exists." },
  1075: { name: "EpochAlreadyRevoked", message: "The key epoch is already revoked." },
  1076: { name: "AdminTransferPending", message: "An admin transfer is already pending." },
  1077: { name: "NoPendingAdminTransfer", message: "No admin transfer is pending." },
  1078: { name: "FeeChangePending", message: "A fee change is already pending." },
  1079: { name: "NoPendingFeeChange", message: "No fee change is pending." },
  1090: { name: "MaxIsZero", message: "max must be greater than zero." },
  1091: { name: "DomainTooLong", message: "The derivation domain is longer than 64 bytes." },
  1092: { name: "DerivationFailed", message: "Range derivation failed (both candidates rejected; probability below 2^-128)." },
  1100: { name: "InternalState", message: "Contract state that must exist is missing (possibly archived; restore it and retry)." },
  1101: { name: "Overflow", message: "A counter overflowed." },
};

/** A call the VRF contract (or a contract it called) refused. */
export class VrfContractError extends Error {
  constructor(
    /** The contract function that was called. */
    readonly fn: string,
    /** N of `Error(Contract, #N)`. */
    readonly code: number,
    /** The error's name in the VRF contract, or `null` if the number is not one of its errors. */
    readonly errorName: string | null,
    message: string
  ) {
    super(message);
    this.name = "VrfContractError";
  }
}

/** N of the first `Error(Contract, #N)` in a simulation error or result text, else `null`. */
export function contractErrorCode(text: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * Turn a failure text into a `VrfContractError` when it carries a contract
 * error number, else a plain `Error`. A number outside the VRF contract's own
 * range comes from a contract it called: the fee token (for example an
 * insufficient balance during `request`) or the consumer's `on_vrf` (during
 * `deliver`).
 */
export function toContractError(fn: string, text: string): Error {
  const code = contractErrorCode(text);
  if (code === null) return new Error(`${fn} failed: ${text}`);
  const known = VRF_CONTRACT_ERRORS[code];
  return known
    ? new VrfContractError(fn, code, known.name, `${fn}: ${known.name} (#${code}). ${known.message}`)
    : new VrfContractError(
        fn,
        code,
        null,
        `${fn}: contract error #${code}, not one of the VRF contract's errors. It comes from a contract ` +
          `the VRF contract called (the fee token, or the consumer's on_vrf).`
      );
}

/** Domain prefix of every contract derivation (`DERIVE_DOMAIN`). */
export const DERIVE_DOMAIN = "VREP_DERIVE_V2";
/** Longest domain accepted by `derive_range_for_domain`. */
export const MAX_DERIVE_DOMAIN_LEN = 64;
const TAG_U64 = 0x01;
const TAG_RANGE = 0x02;
const TAG_RANGE_DOMAIN = 0x03;
const TWO_128 = 1n << 128n;

function be64(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v);
  return b;
}

function be32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v);
  return b;
}

function bytesToBigInt(b: Uint8Array): bigint {
  return b.length === 0 ? 0n : BigInt("0x" + toHex(b));
}

function deriveHash(tag: number, requestId: bigint, parts: Uint8Array[], beta: Uint8Array): Uint8Array {
  if (beta.length !== 32) throw new Error("beta must be exactly 32 bytes");
  if (requestId < 0n || requestId > U64_MAX) throw new Error("requestId must be a u64");
  const input = Buffer.concat([
    Buffer.from(DERIVE_DOMAIN, "utf8"),
    Uint8Array.of(tag),
    be64(requestId),
    ...parts,
    beta,
  ]);
  return new Uint8Array(sha256(input));
}

function checkMax(max: bigint): void {
  if (max <= 0n || max > U64_MAX) throw new Error("max must be in [1, 2^64 - 1]");
}

/**
 * Exact-uniform reduction of a 32-byte hash into [0, max), identical to the
 * contract's `reduce_uniform()`: two 128-bit big-endian candidates, each
 * accepted iff `c < 2^128 - (2^128 mod max)`. Throws if both are rejected
 * (probability < 2^-128), exactly where the contract panics. No biased fallback.
 */
export function reduceUniform(hash: Uint8Array, max: bigint): bigint {
  if (hash.length !== 32) throw new Error("hash must be 32 bytes");
  checkMax(max);
  const limit = TWO_128 - (TWO_128 % max);
  for (const half of [hash.subarray(0, 16), hash.subarray(16, 32)]) {
    const c = bytesToBigInt(half);
    if (c < limit) return c % max;
  }
  throw new Error("range derivation failed: both candidates rejected");
}

/** Offline equivalent of the contract's `derive_random(request_id)`. */
export function deriveU64FromBeta(beta: Uint8Array, requestId: bigint): bigint {
  return bytesToBigInt(deriveHash(TAG_U64, requestId, [], beta).subarray(0, 8));
}

/**
 * Offline equivalent of the contract's `derive_random_in_range(request_id, max)`:
 * an exactly uniform value in [0, max).
 */
export function deriveRangeFromBeta(beta: Uint8Array, requestId: bigint, max: bigint): bigint {
  checkMax(max);
  if (max === 1n) {
    deriveHash(TAG_RANGE, requestId, [], beta); // still validate inputs
    return 0n;
  }
  return reduceUniform(deriveHash(TAG_RANGE, requestId, [be64(max)], beta), max);
}

/**
 * Offline equivalent of the contract's `derive_range_for_domain(request_id, domain, max)`.
 * **The domain must be fixed before fulfillment**, otherwise it can be ground.
 */
export function deriveRangeForDomainFromBeta(
  beta: Uint8Array,
  requestId: bigint,
  domain: Uint8Array,
  max: bigint
): bigint {
  checkMax(max);
  if (domain.length > MAX_DERIVE_DOMAIN_LEN) throw new Error("domain exceeds maximum length");
  if (max === 1n) return 0n;
  const h = deriveHash(TAG_RANGE_DOMAIN, requestId, [be32(domain.length), domain, be64(max)], beta);
  return reduceUniform(h, max);
}

const U64_MAX = (1n << 64n) - 1n;

/**
 * Number of values in [min, max], as the contract's exclusive u64 bound.
 * Throws for ranges outside u64 and for [0, 2^64 - 1], whose span (2^64) can't
 * be encoded as a u64 (nativeToScVal would otherwise fail with a less useful
 * error).
 */
function inclusiveSpan(min: bigint, max: bigint): bigint {
  if (max < min) throw new Error("max must be >= min");
  if (min < 0n || max > U64_MAX) throw new Error("min and max must be within u64 [0, 2^64 - 1]");
  const span = max - min + 1n;
  if (span > U64_MAX) {
    throw new Error(
      "range [0, 2^64 - 1] has 2^64 values and cannot be expressed as the contract's " +
        "exclusive u64 bound; use deriveU64FromBeta() or the raw beta instead"
    );
  }
  return span;
}

/**
 * Derive a random number in the inclusive range [min, max] client-side from a
 * beta output hex string, without a contract call.
 *
 * @deprecated Not the contract's function, and only negligibly (≤ 2^-64)
 * rather than exactly uniform. Use `deriveRangeFromBeta()`, which reproduces
 * the contract's `derive_random_in_range(request_id, max)` exactly.
 *
 * Bias: this consumes **128 bits** of beta and reduces modulo the range. For a
 * uniform `x` in [0, 2^128) and any range < 2^64, the deviation between residue
 * classes is bounded by `range / 2^128 <= 2^-64` — cryptographically negligible.
 *
 * An earlier version used only the first 64 bits, which gave a bias of up to
 * `range / 2^64`; that becomes significant for very large ranges (approaching
 * 50% skew as the range approaches 2^63).
 */
export function deriveRandomFromBeta(betaHex: string, min: bigint, max: bigint): bigint {
  if (max <= min) throw new Error("max must be greater than min");
  const hex = betaHex.startsWith("0x") ? betaHex.slice(2) : betaHex;
  if (hex.length < 32) throw new Error("beta must provide at least 16 bytes (32 hex chars)");
  const range = max - min + 1n;
  // 32 hex chars = 16 bytes = 128 bits of entropy.
  const betaValue = BigInt("0x" + hex.slice(0, 32));
  return min + (betaValue % range);
}

/** Convert Uint8Array to hex string */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export { Keypair } from "@stellar/stellar-sdk";

/**
 * Network passphrases.
 *
 * Re-exported from `@stellar/stellar-sdk` with an added `MAINNET` alias for
 * `PUBLIC`: "mainnet" is the term used throughout this project's docs, while
 * the upstream SDK calls the live network `PUBLIC`. Both keys are valid.
 */
export const Networks = {
  ...StellarNetworks,
  /** Alias of `PUBLIC` — the live Stellar network. */
  MAINNET: StellarNetworks.PUBLIC,
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
