# stellar-vrf-sdk

[![npm](https://img.shields.io/npm/v/stellar-vrf-sdk.svg)](https://www.npmjs.com/package/stellar-vrf-sdk)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/NibrasD/Stellar-VRF/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)](https://nodejs.org)

JavaScript/TypeScript SDK for the **Stellar VRF Oracle** — publicly verifiable
on-chain randomness for Stellar/Soroban.

Randomness is produced from the [drand](https://drand.love) quicknet beacon and
proven with a **BLS12-381 pairing check executed on-chain**, so every result is
independently auditable.

> **What is guaranteed:** no one can choose or change a result — not the oracle
> operator, not the contract admin, not the requester. A request is bound, when it
> is made, to the oracle key active at that moment and to a drand round published
> 9–12 seconds later; the drand key is fixed and the contract code is immutable.
> **What is not:** the operator can fail to answer. The request is then refundable
> after 5 minutes, and your application must cancel the draw instead of requesting
> again. See the
> [security model](https://github.com/NibrasD/Stellar-VRF/blob/main/docs/V2_SECURITY_MODEL.md).

**SDK 3.x is for the V2 contract.** Mainnet contract id:
`CBJT2EP7R2TQKK7BUD7TGINBK75VJEMFPFJBQBS2KSGWS4RZMQKDQNNU` (the current address is always in the
[repository README](https://github.com/NibrasD/Stellar-VRF#deployments)).
SDK 2.x is for the earlier V1 contract and does not work with V2.

- 🔬 [Interactive Playground](https://stellarvrf.dev/playground/)
- 📊 [Live Dashboard](https://stellarvrf.dev/dashboard/)
- 📖 [Integration Guide](https://stellarvrf.dev/example-dapp/)
- 🦀 Rust SDK: [`stellar-vrf-sdk`](https://crates.io/crates/stellar-vrf-sdk)

## Requirements

- **Node.js ≥ 22.12.0** (required by `@stellar/stellar-sdk` v17)
- A funded Stellar account: a request pays the contract's fee (`getFee()`, 0.3 XLM on
  Mainnet at launch) plus the network fee

## Installation

```bash
npm install stellar-vrf-sdk @stellar/stellar-sdk
```

## How it works

```
Your dApp ──request()──▶ VRF Contract ◀──fulfill()── Oracle
                              │                        │
                              │                  drand beacon
                              ▼                  BLS-VRF proof
                   ✓ pairing check verified on-chain
                   ✓ random output recorded on-chain
```

1. You call `request()` with arbitrary context bytes. The request is bound to the
   oracle's current key and to a **future** drand round.
2. The oracle waits for that round, then builds a BLS12-381 VRF proof.
3. The contract verifies the proof on-chain and stores the output. This must happen
   within 5 minutes; after that the request can only be refunded.
4. You read the result, or derive a number in any range.

Request ids are 64-bit numbers derived from the requester and its own counter. They
are **not sequential**: always keep them as `bigint`.

## Quick Start

```typescript
import { VrfClient, Networks } from "stellar-vrf-sdk";
import { Keypair } from "@stellar/stellar-sdk";

const client = new VrfClient({
  contractId: "CBJT2EP7R2TQKK7BUD7TGINBK75VJEMFPFJBQBS2KSGWS4RZMQKDQNNU",
  rpcUrl: "https://mainnet.sorobanrpc.com",
  networkPassphrase: Networks.PUBLIC,
  // Server-side only: load the key from your secret store / environment.
  // Never hard-code it, and never put a secret key in a web page.
  keypair: Keypair.fromSecret(process.env.VRF_REQUESTER_SECRET!),
});

// Submit a randomness request
const context = new TextEncoder().encode("my-game-round-42");
const requestId = await client.request(context);
console.log("Request ID:", requestId);

// Wait for fulfillment (typically 10–30 seconds; refundable after 5 minutes)
const proof = await client.waitForFulfillment(requestId, 330_000);
console.log("Random output:", Buffer.from(proof.betaOutput).toString("hex"));

// Derive a number in range [1, 100]
const roll = await client.deriveRandomInRange(requestId, 1n, 100n);
console.log("Random roll:", roll);
```

## API Reference

### `new VrfClient(config)`

| Field | Type | Description |
|---|---|---|
| `contractId` | `string` | VRF contract address (C...) |
| `rpcUrl` | `string` | Soroban RPC URL |
| `networkPassphrase` | `string` | Stellar network passphrase |
| `keypair` | `Keypair` | Keypair for signing transactions |
| `maxFee` | `string?` | Inclusion fee bid in stroops (default: `"1000000"`) |
| `maxTotalFee` | `string?` | Refuse to sign a transaction whose total fee (bid + resource fee) is above this, in stroops (default: `"5000000"`) |
| `allowHttp` | `boolean?` | Allow a plaintext `http://` RPC to a non-loopback host (default `false`). `rpcUrl` must otherwise be `https://`; `http://localhost` is always allowed. |

### Methods

| Method | Returns | Description |
|---|---|---|
| `request(context, options?)` | `Promise<bigint>` | Submit a randomness request |
| `isFulfilled(requestId)` | `Promise<boolean>` | Check if request is fulfilled |
| `getProof(requestId)` | `Promise<VrfProof \| null>` | Get the VRF proof |
| `waitForFulfillment(requestId, timeoutMs?, intervalMs?)` | `Promise<VrfProof>` | Wait for fulfillment |
| `deriveRandomInRange(requestId, min, max)` | `Promise<bigint>` | Exactly uniform random number in inclusive range `[min, max]` (contract `derive_random_in_range`) |
| `deriveRangeForDomain(requestId, domain, min, max)` | `Promise<bigint>` | Same, with a short domain separator (≤ 64 bytes) for several independent draws. **The domain must be fixed before fulfillment**: a constant, never a user-chosen value |
| `getBeta(requestId)` | `Promise<Uint8Array>` | The verified 32-byte output. Kept after `cleanup_proof()` |
| `isRefunded(requestId)` | `Promise<boolean>` | Whether the request was refunded (it then has no result) |
| `timeoutRefund(requestId)` | `Promise<string>` | Refund an unfulfilled request after the 5-minute window (requester; anyone after 24 h) |
| `emergencyRefund(requestId)` | `Promise<string>` | Refund an unfulfilled request whose key epoch was revoked (anyone) |
| `deliver(requestId)` | `Promise<string>` | Run the registered `on_vrf` callback of a fulfilled request (anyone; retryable) |
| `pendingCallback(requestId)` | `Promise<string \| null>` | The callback still waiting for `deliver()` |
| `getRequestEpoch(requestId)` | `Promise<number>` | The key epoch the request is bound to |
| `getFee()` | `Promise<{ token, amount }>` | The fee a new request pays |
| `getMaxFee()` | `Promise<bigint>` | The highest fee the admin can ever set |
| `pendingFeeChange()` | `Promise<{ newFeeAmount, executeAfter: Date } \| null>` | A proposed fee change that has not taken effect yet |

> ⚠ **Domains must be committed before fulfillment.** `deriveRangeForDomain` /
> `deriveRangeForDomainFromBeta` work after the result is public, so a domain chosen
> afterwards can be ground (try `A`, `B`, `C`, keep the best). If the value must be fair,
> the domain has to be a constant or a value stored before `request()`.

> **3.0 (V2 contract):** request ids are no longer sequential; the proof has no
> `publicKey` (the key is the one of the request's epoch, `getRequestEpoch`); a
> callback runs in a separate `deliver()` transaction; contract refusals are
> `VrfContractError`s with a name and a number.

### Callbacks

A callback (`on_vrf`) is delivered only to the requester itself, and only when
the requester is a contract. This SDK requests as an account, so it has no
callback option: `request(context, { callbackContract })` throws. A contract
that wants a callback calls `request_with_callback` itself (see
[`consumer-example`](https://github.com/NibrasD/Stellar-VRF/tree/main/consumer-example));
`fulfill()` then runs no consumer code and `on_vrf` is called by
`deliver(requestId)`, which this SDK can send for any request.

### Utility Functions

```typescript
import { deriveRangeFromBeta, deriveRangeForDomainFromBeta, deriveU64FromBeta } from "stellar-vrf-sdk";

// Offline, byte-for-byte identical to the contract (shared test vectors):
const beta = await client.getBeta(requestId);
const roll = 1n + deriveRangeFromBeta(beta, requestId, 6n);   // == deriveRandomInRange(requestId, 1n, 6n)
const card = deriveRangeForDomainFromBeta(beta, requestId, new TextEncoder().encode("card-1"), 52n);
const word = deriveU64FromBeta(beta, requestId);              // == contract derive_random()
```

`deriveRandomFromBeta(betaHex, min, max)` is **deprecated**. It isn't the
contract's function, and it's only negligibly (≤ 2^-64) rather than exactly
uniform.

## Networks

```typescript
import { Networks } from "stellar-vrf-sdk";

Networks.TESTNET  // "Test SDF Network ; September 2015"
Networks.PUBLIC   // "Public Global Stellar Network ; September 2015"
```

## Independently verifying a result

The contract checked the proof on-chain, and you can re-check it. The proof stays in
contract storage until `cleanup_proof()` removes it or storage TTL archives it, and it
is always recoverable from the `fulfill` transaction:

```typescript
const proof = await client.getProof(requestId);
const epoch = await client.getRequestEpoch(requestId);

// alpha = sha256("STELLAR_VRF_ALPHA_V2" ‖ contract ‖ request_id ‖ context ‖
//                drand_round ‖ sha256(drand_signature) ‖ epoch_id)
// beta  = sha256("VREP_BETA_V1" ‖ gamma)
// The contract checked e(gamma, G2) == e(H(alpha), PK_epoch) on-chain, where
// PK_epoch is the oracle key of the epoch the request was bound to.
console.log(proof.drandRound);      // which drand beacon was used
console.log(proof.gammaPoint);      // G1 VRF output point
```

Cross-check the beacon yourself against the public drand API:

```
https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/<round>
```

## Error handling

Every refusal by the contract is a `VrfContractError` with the error's name, its
number (`Error(Contract, #N)` on-chain) and an explanation:

```typescript
import { VrfContractError } from "stellar-vrf-sdk";

try {
  await client.timeoutRefund(requestId);
} catch (e) {
  if (e instanceof VrfContractError) {
    console.log(e.errorName, e.code);   // "TimeoutNotReached" 1060
    console.log(e.message);             // "...still inside its fulfillment window..."
  }
}
```

| Name | # | Meaning |
|---|---|---|
| `RequestNotFound` | 1030 | No request with this id |
| `AlreadyFulfilled` | 1031 | The request is already fulfilled |
| `AlreadyRefunded` | 1032 | The request was refunded; it has no result |
| `NotFulfilled` | 1033 | Not fulfilled yet |
| `FulfillmentWindowClosed` | 1042 | Past the 5-minute deadline; only a refund is possible |
| `NoPendingCallback` | 1050 | No callback is waiting for `deliver()` |
| `ProofNotFound` | 1051 | Fulfilled, but the proof was removed by `cleanup_proof` (`getBeta` still works) |
| `TimeoutNotReached` | 1060 | Still inside the fulfillment window; not refundable yet |
| `EpochNotActive` | 1023 | The oracle's key epoch is revoked; no new requests until a rotation |
| `ContextTooLong` | 1022 | Context longer than 1024 bytes |

The full table is exported as `VRF_CONTRACT_ERRORS`. A `VrfContractError` whose
`errorName` is `null` carries a number that is not one of the VRF contract's: it comes
from a contract the VRF contract called, usually the fee token (not enough balance
for the fee) or a consumer's `on_vrf`.

## If the oracle does not answer

A request can be fulfilled only within 5 minutes (100 drand rounds) of its bound
round. After that:

```typescript
try {
  await client.waitForFulfillment(requestId, 330_000);
} catch {
  await client.timeoutRefund(requestId);   // the fee comes back to the requester
  // cancel the draw in your application
}
```

**Never request new randomness for the same event after a refund.** Whoever withheld
the first result would get a second roll. Cancel or void the event instead.

## Security notes

- Your secret key is used **locally** to sign transactions; it is never transmitted.
- A request is bound to a *future* drand round and to a fixed oracle key, so there is
  exactly one valid output and nobody can pick another.
- The output is public from `fulfill()` on. Freeze everything the outcome depends on
  **before** you request.
- See the [security model](https://github.com/NibrasD/Stellar-VRF/blob/main/docs/V2_SECURITY_MODEL.md)
  and the internal, AI-assisted [security review](https://github.com/NibrasD/Stellar-VRF/blob/main/docs/SECURITY_REVIEW_2026-12.md)
  (not an independent audit).

## Links

- [Repository](https://github.com/NibrasD/Stellar-VRF)
- [Issues](https://github.com/NibrasD/Stellar-VRF/issues)

## License

MIT
