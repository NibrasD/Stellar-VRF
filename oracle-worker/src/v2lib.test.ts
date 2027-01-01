/**
 * v2lib.test.ts — governance scripts sign only the authorizations their call
 * needs, and generate unbiased BLS secrets.
 */

import { describe, it, expect } from "vitest";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { bls12_381 } from "@noble/curves/bls12-381";
// @ts-expect-error: plain .mjs helper without type declarations
import { checkAuthEntries, contractCallInvocation, deploymentInvocations, randomBlsSecret } from "../v2_lib.mjs";

const CONTRACT = "CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const entry = (invocationXdr: Buffer) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: xdr.SorobanAuthorizedInvocation.fromXDR(invocationXdr),
  });

describe("checkAuthEntries", () => {
  const args = [nativeToScVal(3, { type: "u32" })];
  const allowed = [contractCallInvocation(CONTRACT, "execute_key_rotation", args)];

  it("accepts exactly the expected call", () => {
    expect(() => checkAuthEntries([entry(allowed[0])], allowed, "t")).not.toThrow();
    expect(() => checkAuthEntries([], allowed, "t")).not.toThrow();
  });

  it("refuses a token transfer, other arguments, or another function", () => {
    const transfer = contractCallInvocation(XLM_SAC, "transfer", [
      new Address(Keypair.random().publicKey()).toScVal(),
      new Address(Keypair.random().publicKey()).toScVal(),
      nativeToScVal(1n, { type: "i128" }),
    ]);
    expect(() => checkAuthEntries([entry(transfer)], allowed, "t")).toThrow(/unexpected invocation/);
    const other = contractCallInvocation(CONTRACT, "execute_key_rotation", [nativeToScVal(4, { type: "u32" })]);
    expect(() => checkAuthEntries([entry(other)], allowed, "t")).toThrow(/unexpected invocation/);
    const fn = contractCallInvocation(CONTRACT, "propose_admin_transfer", args);
    expect(() => checkAuthEntries([entry(allowed[0]), entry(fn)], allowed, "t")).toThrow(/unexpected invocation/);
  });

  it("refuses the expected call with something nested under it", () => {
    const outer = xdr.SorobanAuthorizedInvocation.fromXDR(allowed[0]);
    const nested = new xdr.SorobanAuthorizedInvocation({
      function: outer.function,
      subInvocations: [xdr.SorobanAuthorizedInvocation.fromXDR(contractCallInvocation(XLM_SAC, "transfer", []))],
    });
    expect(() => checkAuthEntries([entry(Buffer.from(nested.toXDR()))], allowed, "t")).toThrow(/unexpected invocation/);
  });
});

describe("deploymentInvocations", () => {
  it("covers the create call and the constructor of the derived contract address", () => {
    const admin = Keypair.random().publicKey();
    const roots = deploymentInvocations(
      "Test SDF Network ; September 2015",
      admin,
      Buffer.alloc(32, 7),
      Buffer.alloc(32, 9),
      [nativeToScVal(1, { type: "u32" })]
    );
    expect(roots).toHaveLength(3);
    const ctor = xdr.SorobanAuthorizedInvocation.fromXDR(roots[2]);
    expect(String((ctor.function as unknown as { contractFn: { functionName: unknown } }).contractFn.functionName)).toBe("__constructor");
  });

  it("accepts the constructor nested in the create call, and nothing else there", () => {
    const admin = Keypair.random().publicKey();
    const args = [nativeToScVal(1, { type: "u32" })];
    const roots = deploymentInvocations("Test SDF Network ; September 2015", admin, Buffer.alloc(32, 7), Buffer.alloc(32, 9), args);
    const create = xdr.SorobanAuthorizedInvocation.fromXDR(roots[0]);
    const ctor = xdr.SorobanAuthorizedInvocation.fromXDR(roots[2]);
    const withSub = (subInvocations: xdr.SorobanAuthorizedInvocation[]) => {
      const root = new xdr.SorobanAuthorizedInvocation({ function: create.function, subInvocations });
      return [{ rootInvocation: root }] as unknown as xdr.SorobanAuthorizationEntry[];
    };
    expect(() => checkAuthEntries(withSub([ctor]), roots, "t")).not.toThrow();
    const other = xdr.SorobanAuthorizedInvocation.fromXDR(
      deploymentInvocations("Test SDF Network ; September 2015", admin, Buffer.alloc(32, 8), Buffer.alloc(32, 9), args)[2]
    );
    expect(() => checkAuthEntries(withSub([other]), roots, "t")).toThrow(/unexpected invocation/);
    expect(() => checkAuthEntries(withSub([ctor, ctor]), roots, "t")).toThrow(/unexpected invocation/);
  });
});

describe("randomBlsSecret", () => {
  it("returns scalars in [2, r)", () => {
    for (let i = 0; i < 200; i++) {
      const sk = BigInt("0x" + randomBlsSecret());
      expect(sk > 1n && sk < bls12_381.fields.Fr.ORDER).toBe(true);
    }
  });
});
