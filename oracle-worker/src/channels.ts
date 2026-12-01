/**
 * channels.ts — submit several fulfill() transactions per ledger.
 *
 * A Stellar account can have at most one transaction applied per ledger (its
 * transactions carry consecutive sequence numbers, and Soroban transactions
 * from one source do not queue up within a ledger). With the operator account
 * as the only transaction source the worker therefore fulfills about one
 * request per ledger (~5 s). The contract's fulfillment window is 100 drand
 * rounds (~60 ledgers), so a burst larger than that cannot all be served.
 *
 * The contract does not care who SENDS a fulfill(): it requires the
 * AUTHORIZATION of the request's operator (`oracle_address.require_auth()`).
 * So extra "channel" accounts can be the transaction source and pay the
 * network fee, while the operator authorizes each call with a signed Soroban
 * auth entry. N channels plus the operator itself give N + 1 fulfillments per
 * ledger. A channel key can do nothing on its own: without the operator's
 * signature the contract refuses the call. It only holds XLM for fees.
 *
 * This is a worker-only feature. Nothing in the contract changes.
 */

import { Keypair } from "@stellar/stellar-sdk";

/** A transaction source the pool can hand out. `null` = the operator account itself. */
export type Slot = Keypair | null;

/** Parse CHANNEL_SECRETS: comma-separated Stellar secret keys, distinct, none of them an operator. */
export function parseChannelSecrets(raw: string | undefined, operatorPublicKeys: readonly string[]): Keypair[] {
  const parts = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: Keypair[] = [];
  for (const secret of parts) {
    let kp: Keypair;
    try {
      kp = Keypair.fromSecret(secret);
    } catch {
      throw new Error("CHANNEL_SECRETS contains a value that is not a Stellar secret key (S…)");
    }
    const pub = kp.publicKey();
    if (operatorPublicKeys.includes(pub)) {
      throw new Error(`CHANNEL_SECRETS must not contain an operator account (${pub}): it is already a source`);
    }
    if (seen.has(pub)) throw new Error(`CHANNEL_SECRETS lists ${pub} twice`);
    seen.add(pub);
    out.push(kp);
  }
  return out;
}

/**
 * Hands out transaction sources, one holder at a time each, first come first
 * served. The operator slot (`null`) is always present, so a worker without
 * channels behaves exactly as before.
 */
export class SourcePool {
  private idle: Slot[];
  private waiters: Array<(slot: Slot) => void> = [];
  /** Channels taken out of rotation (for example: balance too low), by public key. */
  private disabled = new Map<string, string>();

  constructor(private readonly channels: readonly Keypair[]) {
    // Channels first: the operator account is also used for deliver(), so
    // prefer the channels for fulfillments when they are free.
    this.idle = [...channels, null];
  }

  get size(): number {
    return this.channels.length + 1 - this.disabled.size;
  }

  /** Stop using a channel until `enable` is called. The operator slot cannot be disabled. */
  disable(publicKey: string, reason: string): void {
    if (!this.channels.some((c) => c.publicKey() === publicKey)) return;
    this.disabled.set(publicKey, reason);
    this.idle = this.idle.filter((s) => s === null || s.publicKey() !== publicKey);
  }

  enable(publicKey: string): void {
    if (!this.disabled.delete(publicKey)) return;
    const kp = this.channels.find((c) => c.publicKey() === publicKey);
    if (!kp || this.idle.includes(kp)) return;
    const next = this.waiters.shift();
    if (next) next(kp);
    else this.idle.unshift(kp); // channels are preferred over the operator slot
  }

  disabledChannels(): ReadonlyMap<string, string> {
    return this.disabled;
  }

  /** Run `fn` with exclusive use of one source. */
  async run<T>(fn: (slot: Slot) => Promise<T>): Promise<T> {
    const slot = await this.take();
    try {
      return await fn(slot);
    } finally {
      // A channel disabled while it was in use stays out of rotation.
      if (slot === null || !this.disabled.has(slot.publicKey())) this.give(slot);
    }
  }

  private take(): Promise<Slot> {
    if (this.idle.length > 0) return Promise.resolve(this.idle.shift() as Slot);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private give(slot: Slot): void {
    const next = this.waiters.shift();
    if (next) next(slot);
    else this.idle.push(slot);
  }
}
