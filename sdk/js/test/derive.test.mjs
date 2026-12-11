// derive.test.mjs — the JS SDK's offline derivation must match the contract
// byte-for-byte. Run after `npm run build`:  npm test
// Vectors are shared with soroban-contract (test_derive_vectors_shared_with_sdks)
// and sdk/rust (test_derive_vectors_match_contract).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveU64FromBeta,
  deriveRangeFromBeta,
  deriveRangeForDomainFromBeta,
  reduceUniform,
  MAX_DERIVE_DOMAIN_LEN,
  checkRpcUrl,
  VRF_CONTRACT_ERRORS,
  VrfContractError,
  contractErrorCode,
  toContractError,
  shiftIntoRange,
} from "../dist/index.js";
import { readFileSync } from "node:fs";

test("contract errors: the SDK table equals the contract's Error enum", () => {
  const src = readFileSync(new URL("../../../soroban-contract/src/lib.rs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("pub enum Error {"), src.indexOf("}\n", src.indexOf("pub enum Error {")));
  const fromRust = [...body.matchAll(/^\s+(\w+) = (\d+),/gm)].map((m) => [Number(m[2]), m[1]]);
  assert.ok(fromRust.length >= 45);
  assert.deepEqual(
    Object.entries(VRF_CONTRACT_ERRORS).map(([c, e]) => [Number(c), e.name]).sort((a, b) => a[0] - b[0]),
    fromRust.sort((a, b) => a[0] - b[0])
  );
  for (const e of Object.values(VRF_CONTRACT_ERRORS)) assert.ok(e.message.length > 10);
});

test("contract errors: decoding", () => {
  assert.equal(contractErrorCode("HostError: Error(Contract, #1060)\n\nEvent log ..."), 1060);
  assert.equal(contractErrorCode("HostError: Error(WasmVm, InvalidAction)"), null);
  const e = toContractError("timeout_refund", "HostError: Error(Contract, #1060)");
  assert.ok(e instanceof VrfContractError);
  assert.equal(e.code, 1060);
  assert.equal(e.errorName, "TimeoutNotReached");
  assert.match(e.message, /still inside its fulfillment window/);
  // A number that is not the VRF contract's (here: the fee token) is not given a VRF name.
  const t = toContractError("request", "HostError: Error(Contract, #10)");
  assert.ok(t instanceof VrfContractError);
  assert.equal(t.errorName, null);
  assert.match(t.message, /fee token/);
  // No contract error at all: a plain Error.
  assert.ok(!(toContractError("request", "ECONNRESET") instanceof VrfContractError));
});

test("rpcUrl: HTTPS required; http only to loopback or with explicit allowHttp", () => {
  assert.equal(checkRpcUrl("https://mainnet.sorobanrpc.com"), false);
  assert.equal(checkRpcUrl("http://localhost:8000/soroban/rpc"), true);
  assert.equal(checkRpcUrl("http://127.0.0.1:8000"), true);
  assert.throws(() => checkRpcUrl("http://rpc.example.com"), /plaintext http/);
  assert.equal(checkRpcUrl("http://rpc.example.com", true), true);
  assert.throws(() => checkRpcUrl("ftp://rpc.example.com", true), /https/);
  assert.throws(() => checkRpcUrl("not a url"), /Invalid rpcUrl/);
});

const beta = Uint8Array.from({ length: 32 }, (_, i) => i);
const U64_MAX = (1n << 64n) - 1n;

test("shared vectors match the contract", () => {
  assert.equal(deriveU64FromBeta(beta, 7n), 17155214937666214782n);
  assert.equal(deriveRangeFromBeta(beta, 7n, 6n), 4n);
  assert.equal(deriveRangeFromBeta(beta, 7n, 1000000n), 889164n);
  assert.equal(deriveRangeFromBeta(beta, 7n, U64_MAX), 11798261183955500607n);
  assert.equal(deriveRangeForDomainFromBeta(beta, 7n, new TextEncoder().encode("card-1"), 1000n), 595n);
});

function halves(c1, c2) {
  const h = new Uint8Array(32);
  const dv = new DataView(h.buffer);
  dv.setBigUint64(0, c1 >> 64n); dv.setBigUint64(8, c1 & U64_MAX);
  dv.setBigUint64(16, c2 >> 64n); dv.setBigUint64(24, c2 & U64_MAX);
  return h;
}
const U128_MAX = (1n << 128n) - 1n;

test("reduceUniform follows the contract's accept/reject rule", () => {
  assert.equal(reduceUniform(halves(123456789n, 42n), 1000003n), 123456789n % 1000003n);
  assert.equal(reduceUniform(halves(U128_MAX, 5n), 3n), 2n); // limit rejected, 2nd half used
  assert.throws(() => reduceUniform(halves(U128_MAX, U128_MAX), (1n << 63n) + 1n), /both candidates rejected/);
  assert.equal(reduceUniform(halves(U128_MAX, U128_MAX), 1n << 32n), (1n << 32n) - 1n);
});

test("edge cases", () => {
  assert.equal(deriveRangeFromBeta(beta, 7n, 1n), 0n);
  assert.throws(() => deriveRangeFromBeta(beta, 7n, 0n));
  assert.throws(() => deriveRangeForDomainFromBeta(beta, 7n, new Uint8Array(MAX_DERIVE_DOMAIN_LEN + 1), 10n));
  assert.ok(deriveRangeForDomainFromBeta(beta, 7n, new Uint8Array(MAX_DERIVE_DOMAIN_LEN), 10n) < 10n);
  assert.throws(() => deriveRangeFromBeta(new Uint8Array(16), 7n, 10n), /32 bytes/);
});

test("shiftIntoRange: refuses RPC values outside [0, span)", () => {
  assert.equal(shiftIntoRange(0n, 10n, 5n), 10n);
  assert.equal(shiftIntoRange(4n, 10n, 5n), 14n);
  assert.throws(() => shiftIntoRange(5n, 10n, 5n), /out-of-range/);
  assert.throws(() => shiftIntoRange(-1n, 10n, 5n), /out-of-range/);
  assert.throws(() => shiftIntoRange(2n ** 64n, 0n, 2n ** 64n - 1n), /out-of-range/);
});
