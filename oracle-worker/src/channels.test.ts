/**
 * channels.test.ts — channel accounts: the pool gives each source to one
 * holder at a time, and the operator signs nothing but its own exact
 * fulfill() call.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("./utils.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  bytesToHex: (b: Uint8Array) => Buffer.from(b).toString("hex"),
}));

const CONTRACT = "CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C";
const PASSPHRASE = "Test SDF Network ; September 2015";
vi.mock("./config.js", () => ({
  CONTRACT_ADDRESS: "CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C",
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  TX_FEE: "100",
  MAX_RETRIES: 2,
}));

import { Address, Keypair, authorizeInvocation, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { SourcePool, parseChannelSecrets } from "./channels.js";
import { buildProofScVal, checkSourceAccountAuth, expectedFulfillInvocation, signOperatorAuth } from "./fulfiller.js";
import { FulfillTerminalError } from "./fulfillErrors.js";

describe("parseChannelSecrets", () => {
  const operator = Keypair.random();
  it("no channels by default", () => {
    expect(parseChannelSecrets(undefined, [operator.publicKey()])).toEqual([]);
    expect(parseChannelSecrets(" , ", [operator.publicKey()])).toEqual([]);
  });
  it("parses a list", () => {
    const a = Keypair.random();
    const b = Keypair.random();
    const got = parseChannelSecrets(`${a.secret()}, ${b.secret()}`, [operator.publicKey()]);
    expect(got.map((k) => k.publicKey())).toEqual([a.publicKey(), b.publicKey()]);
  });
  it("refuses an operator account, a duplicate, and junk", () => {
    const a = Keypair.random();
    expect(() => parseChannelSecrets(operator.secret(), [operator.publicKey()])).toThrow(/operator account/);
    expect(() => parseChannelSecrets(`${a.secret()},${a.secret()}`, [])).toThrow(/twice/);
    expect(() => parseChannelSecrets("not-a-key", [])).toThrow(/not a Stellar secret/);
  });
  it("never puts a secret in an error message", () => {
    try {
      parseChannelSecrets(operator.secret(), [operator.publicKey()]);
    } catch (e) {
      expect(String(e)).not.toContain(operator.secret());
    }
  });
});

describe("SourcePool", () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it("without channels it is the operator slot only, one holder at a time", async () => {
    const pool = new SourcePool([]);
    expect(pool.size).toBe(1);
    let active = 0;
    let maxActive = 0;
    await Promise.all(
      [1, 2, 3, 4].map(() =>
        pool.run(async (slot) => {
          expect(slot).toBeNull();
          maxActive = Math.max(maxActive, ++active);
          await tick();
          active--;
        })
      )
    );
    expect(maxActive).toBe(1);
  });

  it("N channels + the operator run N + 1 at once, never the same source twice", async () => {
    const channels = [Keypair.random(), Keypair.random(), Keypair.random()];
    const pool = new SourcePool(channels);
    const inUse = new Set<string>();
    let maxActive = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        pool.run(async (slot) => {
          const id = slot ? slot.publicKey() : "operator";
          expect(inUse.has(id)).toBe(false);
          inUse.add(id);
          maxActive = Math.max(maxActive, inUse.size);
          await tick();
          inUse.delete(id);
        })
      )
    );
    expect(maxActive).toBe(4);
  });

  it("releases the source when the work throws", async () => {
    const pool = new SourcePool([]);
    await expect(pool.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(pool.run(async () => "ok")).resolves.toBe("ok");
  });

  it("a disabled channel is skipped until enabled; the operator slot always remains", async () => {
    const ch = Keypair.random();
    const pool = new SourcePool([ch]);
    pool.disable(ch.publicKey(), "low balance");
    expect(pool.size).toBe(1);
    const seen: Array<string | null> = [];
    await pool.run(async (s) => { seen.push(s ? s.publicKey() : null); });
    await pool.run(async (s) => { seen.push(s ? s.publicKey() : null); });
    expect(seen).toEqual([null, null]);
    pool.enable(ch.publicKey());
    expect(pool.size).toBe(2);
    await pool.run(async (s) => { seen.push(s ? s.publicKey() : null); });
    expect(seen[2]).toBe(ch.publicKey());
  });

  it("a channel disabled while in use does not come back by itself", async () => {
    const ch = Keypair.random();
    const pool = new SourcePool([ch]);
    await pool.run(async (s) => {
      expect(s?.publicKey()).toBe(ch.publicKey());
      pool.disable(ch.publicKey(), "low balance");
    });
    const seen: Array<string | null> = [];
    await pool.run(async (s) => { seen.push(s ? s.publicKey() : null); });
    await pool.run(async (s) => { seen.push(s ? s.publicKey() : null); });
    expect(seen).toEqual([null, null]);
  });
});

describe("signOperatorAuth — the operator signs only its own exact fulfill()", () => {
  const operator = Keypair.random();
  const PROOF = {
    alphaSeed: Buffer.alloc(32, 1),
    gammaPoint: Buffer.alloc(96, 2),
    betaOutput: Buffer.alloc(32, 3),
    drandRound: 99n,
    drandSignature: Buffer.alloc(96, 4),
  };
  const proofScVal = buildProofScVal(PROOF);
  const ID = 12819282031553731624n;

  /** An unsigned-looking entry as a simulation would return it, for `invocation` and `who`. */
  async function entryFor(invocation: xdr.SorobanAuthorizedInvocation, who: Keypair, authV2: boolean) {
    return authorizeInvocation({ signer: who, validUntilLedgerSeq: 1, invocation, networkPassphrase: PASSPHRASE, authV2 });
  }
  const invocation = (fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = [], contract = CONTRACT) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })
      ),
      subInvocations: sub,
    });
  const good = () => expectedFulfillInvocation(ID, proofScVal);
  const sign = (entries: xdr.SorobanAuthorizationEntry[]) => signOperatorAuth(entries, operator, 500, ID, proofScVal, PASSPHRASE);

  for (const authV2 of [false, true]) {
    it(`signs the exact call (${authV2 ? "address-bound" : "legacy"} credentials)`, async () => {
      const out = await sign([await entryFor(good(), operator, authV2)]);
      expect(out).toHaveLength(1);
      expect(Buffer.from(out[0].rootInvocation.toXDR()).equals(Buffer.from(good().toXDR()))).toBe(true);
    });
  }

  it("refuses another function on the VRF contract", async () => {
    const e = await entryFor(invocation("cleanup_proof", [nativeToScVal(ID, { type: "u64" })]), operator, false);
    await expect(sign([e])).rejects.toBeInstanceOf(FulfillTerminalError);
  });

  it("refuses a token transfer dressed up as the operator's authorization", async () => {
    const xlm = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
    const transfer = invocation(
      "transfer",
      [new Address(operator.publicKey()).toScVal(), new Address(Keypair.random().publicKey()).toScVal(), nativeToScVal(10n ** 9n, { type: "i128" })],
      [],
      xlm
    );
    await expect(sign([await entryFor(transfer, operator, false)])).rejects.toThrow(/exactly this fulfill/);
  });

  it("refuses the right call with something nested under it", async () => {
    const nested = invocation("fulfill", [nativeToScVal(ID, { type: "u64" }), proofScVal], [invocation("transfer", [])]);
    await expect(sign([await entryFor(nested, operator, false)])).rejects.toThrow(/exactly this fulfill/);
  });

  it("refuses a different request id or a different proof", async () => {
    const otherId = invocation("fulfill", [nativeToScVal(ID + 1n, { type: "u64" }), proofScVal]);
    await expect(sign([await entryFor(otherId, operator, false)])).rejects.toThrow(/exactly this fulfill/);
    const otherProof = invocation("fulfill", [nativeToScVal(ID, { type: "u64" }), buildProofScVal({ ...PROOF, drandRound: 100n })]);
    await expect(sign([await entryFor(otherProof, operator, false)])).rejects.toThrow(/exactly this fulfill/);
  });

  it("refuses an entry for another address, and more or fewer than one entry", async () => {
    const stranger = Keypair.random();
    await expect(sign([await entryFor(good(), stranger, false)])).rejects.toThrow(/not for the operator/);
    await expect(sign([])).rejects.toThrow(/exactly 1 auth entry/);
    const e = await entryFor(good(), operator, false);
    await expect(sign([e, e])).rejects.toThrow(/exactly 1 auth entry/);
  });
});

describe("checkSourceAccountAuth — a fulfill() the operator sends itself", () => {
  const proofScVal = buildProofScVal({
    alphaSeed: Buffer.alloc(32, 1),
    gammaPoint: Buffer.alloc(96, 2),
    betaOutput: Buffer.alloc(32, 3),
    drandRound: 99n,
    drandSignature: Buffer.alloc(96, 4),
  } as Parameters<typeof buildProofScVal>[0]);
  const ID = 42n;
  const sourceEntry = (invocation: xdr.SorobanAuthorizedInvocation) =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation,
    });

  it("accepts no entry, or one source-account entry for exactly this fulfill()", () => {
    expect(() => checkSourceAccountAuth([], ID, proofScVal)).not.toThrow();
    const ok = sourceEntry(expectedFulfillInvocation(ID, proofScVal));
    expect(() => checkSourceAccountAuth([ok], ID, proofScVal)).not.toThrow();
  });

  it("refuses anything else the RPC returns", () => {
    const transfer = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(CONTRACT).toScAddress(),
          functionName: "transfer",
          args: [],
        })
      ),
      subInvocations: [],
    });
    expect(() => checkSourceAccountAuth([sourceEntry(transfer)], ID, proofScVal)).toThrow(FulfillTerminalError);
    const ok = sourceEntry(expectedFulfillInvocation(ID, proofScVal));
    expect(() => checkSourceAccountAuth([ok, ok], ID, proofScVal)).toThrow(/at most 1/);
    expect(() => checkSourceAccountAuth([ok], ID + 1n, proofScVal)).toThrow(/exactly this fulfill/);
  });
});
