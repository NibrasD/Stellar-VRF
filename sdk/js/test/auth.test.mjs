// auth.test.mjs — the client signs only the authorizations its own call needs
// (H-1: a consumer's on_vrf, or a hostile RPC, must not get this account to
// authorize a token transfer through deliver()). Run after `npm run build`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { checkAuthEntries } from "../dist/index.js";

const VRF = "CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const me = Keypair.random().publicKey();

const call = (contract, fn, args, subs = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })
    ),
    subInvocations: subs,
  });
const entry = (inv) =>
  new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: inv });
const transfer = (from, to, amount = 3_000_000n) =>
  call(XLM, "transfer", [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })]);

test("deliver: any authorization is refused", () => {
  const id = [nativeToScVal(5n, { type: "u64" })];
  assert.doesNotThrow(() => checkAuthEntries("deliver", VRF, id, me, []));
  const drain = entry(transfer(me, Keypair.random().publicKey(), 10n ** 12n));
  assert.throws(() => checkAuthEntries("deliver", VRF, id, me, [drain]), /refusing to sign/);
});

test("request: exactly request(args) plus the fee transfer to the VRF contract", () => {
  const args = [nativeToScVal(new Uint8Array([1, 2]), { type: "bytes" }), new Address(me).toScVal()];
  const ok = entry(call(VRF, "request", args, [transfer(me, VRF)]));
  assert.doesNotThrow(() => checkAuthEntries("request", VRF, args, me, [ok]));
  assert.doesNotThrow(() => checkAuthEntries("request", VRF, args, me, [entry(call(VRF, "request", args))]));

  const elsewhere = entry(call(VRF, "request", args, [transfer(me, Keypair.random().publicKey())]));
  assert.throws(() => checkAuthEntries("request", VRF, args, me, [elsewhere]), /refusing to sign/);
  const otherArgs = entry(call(VRF, "request", [args[0], new Address(Keypair.random().publicKey()).toScVal()]));
  assert.throws(() => checkAuthEntries("request", VRF, args, me, [otherArgs]), /refusing to sign/);
  const extra = entry(transfer(me, Keypair.random().publicKey()));
  assert.throws(() => checkAuthEntries("request", VRF, args, me, [ok, extra]), /refusing to sign/);
});

test("refunds: exactly the refund call, nothing nested", () => {
  const id = [nativeToScVal(9n, { type: "u64" })];
  assert.doesNotThrow(() => checkAuthEntries("timeout_refund", VRF, id, me, [entry(call(VRF, "timeout_refund", id))]));
  const nested = entry(call(VRF, "timeout_refund", id, [transfer(me, VRF)]));
  assert.throws(() => checkAuthEntries("timeout_refund", VRF, id, me, [nested]), /refusing to sign/);
});
