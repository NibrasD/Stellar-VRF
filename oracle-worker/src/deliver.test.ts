/**
 * deliver.test.ts — the worker pays for deliver(), but `on_vrf` is consumer
 * code: nothing the simulation asks this account to authorize may be signed.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("./utils.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  bytesToHex: (b: Uint8Array) => Buffer.from(b).toString("hex"),
}));
vi.mock("./config.js", () => ({
  CONTRACT_ADDRESS: "CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C",
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  DELIVER_INCLUSION_FEE_STROOPS: 100_000n,
  TX_FEE: "100",
  MAX_RETRIES: 2,
}));

import { Account, Address, Keypair, SorobanDataBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { submitDelivery } from "./deliver.js";

const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** The entry a malicious on_vrf would make the simulation record: XLM transfer from the payer. */
function drainEntry(payer: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(XLM_SAC).toScAddress(),
          functionName: "transfer",
          args: [
            new Address(payer).toScVal(),
            new Address(Keypair.random().publicKey()).toScVal(),
            nativeToScVal(1_000_000_000n, { type: "i128" }),
          ],
        })
      ),
      subInvocations: [],
    }),
  });
}

function fakeServer(payer: Keypair, auth: xdr.SorobanAuthorizationEntry[], minResourceFee = "50000") {
  const data = new SorobanDataBuilder().setResources(1_000_000, 1_000, 1_000).build();
  const server = {
    getAccount: vi.fn(async () => new Account(payer.publicKey(), "1")),
    simulateTransaction: vi.fn(async () => ({
      id: "1",
      latestLedger: 100,
      events: [],
      _parsed: true,
      transactionData: new SorobanDataBuilder(data),
      minResourceFee,
      result: { auth, retval: xdr.ScVal.scvVoid() },
    })),
    sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "ab".repeat(32) })),
    getTransaction: vi.fn(async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS })),
  };
  return server;
}

describe("submitDelivery", () => {
  it("refuses to sign when on_vrf asks the payer to authorize anything (no send)", async () => {
    const payer = Keypair.random();
    const server = fakeServer(payer, [drainEntry(payer.publicKey())]);
    const out = await submitDelivery(server as unknown as rpc.Server, 7n, payer, 300_000n);
    expect(out.delivered).toBe(false);
    if (!out.delivered) expect(out.reason).toMatch(/refusing to sign/);
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("sends a deliver() that needs no authorization, within the fee caps", async () => {
    const payer = Keypair.random();
    const server = fakeServer(payer, []);
    const out = await submitDelivery(server as unknown as rpc.Server, 7n, payer, 300_000n);
    expect(out).toEqual({ delivered: true, hash: "ab".repeat(32) });
    const sent = (server.sendTransaction.mock.calls[0] as unknown[])[0] as { fee: string; operations: { auth?: unknown[] }[] };
    expect(BigInt(sent.fee)).toBeLessThanOrEqual(100_000n + 300_000n);
    expect(sent.operations[0].auth ?? []).toHaveLength(0);
  });

  it("refuses a resource fee above the cap", async () => {
    const payer = Keypair.random();
    const server = fakeServer(payer, [], "300001");
    const out = await submitDelivery(server as unknown as rpc.Server, 7n, payer, 300_000n);
    expect(out.delivered).toBe(false);
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("does not send after losing leadership or below the balance floor", async () => {
    const payer = Keypair.random();
    const s1 = fakeServer(payer, []);
    const lost = await submitDelivery(s1 as unknown as rpc.Server, 7n, payer, 300_000n, { isLeader: () => false });
    expect(lost.delivered).toBe(false);
    expect(s1.sendTransaction).not.toHaveBeenCalled();

    const s2 = fakeServer(payer, []);
    const poor = await submitDelivery(s2 as unknown as rpc.Server, 7n, payer, 300_000n, {
      checkFunds: async () => ({ ok: false, reason: "below floor" }),
    });
    expect(poor).toEqual({ delivered: false, reason: "below floor" });
    expect(s2.sendTransaction).not.toHaveBeenCalled();
  });
});
