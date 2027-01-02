# SDK Release Procedure

## Status

_Registry state checked on 2027-01-01 against the npm registry and the crates.io API._

| SDK | Registry | Published | `latest` |
|---|---|---|---|
| JS — `stellar-vrf-sdk` | npm | 1.0.0, 1.0.1, 2.0.0, 2.0.1, 3.0.0, **3.0.1** | **3.0.1** |
| Rust — `stellar-vrf-sdk` | crates.io | 1.0.0, 1.0.1, 2.0.0, 2.0.1, 3.0.0, **3.0.1** | **3.0.1** |

**3.x is for the live V2 contract** (Mainnet `CBJT2EP7…DQNNU`). 2.x is for the old V1
contract only. 3.0.0 was published on 2026-12-06 and 3.0.1 on 2026-12-15 (the SDK fixes of
[`SECURITY_REVIEW_2026-12.md`](SECURITY_REVIEW_2026-12.md)).

### Earlier release (V1 contract): 2.0.0

The release was **major** because the derivation API followed the contract changes of the
fifth internal review round.

> **Compatibility:** version 2.0.0 works with the V1 contracts
> (Mainnet `CAW6KECQ…UPRX`, Testnet `CAW2UEKL…P3UX`, WASM `6a261a26…`). Changes in 2.0.0:

- **Breaking, both SDKs:** `deriveRandomInRange` / `derive_random_in_range` no longer take a
  `context` argument. The contract dropped it because a caller could choose it after seeing
  `beta` and grind the output.
- **New, both SDKs:** `deriveRangeForDomain` / `derive_range_for_domain` (domain ≤ 64 bytes, must
  be fixed before fulfillment) and `getBeta` / `get_beta`.
- **New, both SDKs:** offline equivalents that match the contract byte-for-byte:
  `deriveU64FromBeta` / `derive_u64_from_beta`, `deriveRangeFromBeta` / `derive_range_from_beta`,
  `deriveRangeForDomainFromBeta` / `derive_range_for_domain_from_beta` and `reduceUniform` /
  `reduce_uniform`. They use **exact** rejection sampling and fail explicitly with probability
  < 2^-128. Shared vectors (beta = `00..1f`, id 7) are asserted by the contract, both SDKs and
  the consumer example.
- **Deprecated:** `deriveRandomFromBeta` / `derive_random_from_beta`.
- **Rust SDK:** new dependency `sha2 = "0.10"`. **JS SDK:** `npm test` runs the vector tests.

Earlier unreleased changes, also included in 2.0.0:

- **Both SDKs:** client-side `deriveRandomFromBeta` / `derive_random_from_beta` now use 128 bits
  of beta instead of 64, which reduces bias for very large ranges. This **changes the output**
  for the same beta, so treat it as a minor release with a changelog note.
- **Both SDKs:** `deriveRandomInRange` / `derive_random_in_range` reject `[0, 2^64 − 1]` with a
  clear error. Its span (2^64) can't be passed as the contract's exclusive u64 bound. The Rust
  SDK previously overflowed here (panic in debug, wrap-to-0 in release). The Rust
  `derive_random_from_beta` now supports the full `[0, u64::MAX]` range; it previously
  overflowed before widening.
- **Rust SDK:** event `requester` values are proper StrKey addresses. Previously they were a
  non-decodable `G<hex>` string.
- **Docs:** the legacy client-side helpers are documented as **not** the same function as the
  contract's `derive_random_in_range`. Use the new `*FromBeta` functions above instead.

Publishing needs maintainer credentials: `npm login` with a publish-capable token, and
`cargo login`. After publishing, update the table above.

### ✅ Resolved in v1.0.1 — `Networks.MAINNET` was undefined in npm v1.0.0

Post-publish verification from a clean directory (`npm install stellar-vrf-sdk`)
found that `Networks.MAINNET` — the exact expression used in the README and in
the SDK's own doc comment — evaluated to **`undefined`**:

```js
import { VrfClient, Networks } from "stellar-vrf-sdk";
// VrfClient: function          ✔
// Networks.MAINNET: undefined  ✘  → networkPassphrase would be undefined
```

Cause: v1.0.0 did `export { Networks } from "@stellar/stellar-sdk"`, and
upstream names the live network **`PUBLIC`**, not `MAINNET`
(`PUBLIC,TESTNET,FUTURENET,SANDBOX,STANDALONE`).

**Fixed in the repo** (`sdk/js/src/index.ts`): `Networks` is now re-exported with
an added `MAINNET` alias for `PUBLIC`, so both spellings work and the documented
example is correct. Version bumped to **1.0.1** and **published** to npm.

(Historical) `npm publish` for 1.0.1 was first blocked by a staging-only token
(`E_STAGE_REQUIRED`). It was later published with a publish-capable token. See the status
table above.

### Rust SDK — PUBLISHED ✅

Initial publish (1.0.0); 1.0.1 followed on 2026-09-22:

```
Uploaded stellar-vrf-sdk v1.0.0 to registry `crates-io`
Published stellar-vrf-sdk v1.0.0 at registry `crates-io`
```

1.0.0 was independently verified from a clean scratch project:

```bash
cargo init --bin crate_check && cargo add stellar-vrf-sdk
#     Updating crates.io index
#       Adding stellar-vrf-sdk v1.0.0 to dependencies
#      Locking 164 packages to latest Rust 1.95.0 compatible versions
```

(Historical, at the time of 1.0.1.) The registry now lists `2.0.0`, `1.0.1` and `1.0.0`.
URL: <https://crates.io/crates/stellar-vrf-sdk>

### JS SDK — PUBLISHED ✅

Published by the maintainer as unscoped **`stellar-vrf-sdk`** (matching the crate
name). The `@stellar-vrf` and `@nibrasd` scopes do not exist, so scoped names
returned `404 Not Found`; the unscoped name is the one that works.

URL: <https://www.npmjs.com/package/stellar-vrf-sdk>

Independently verified from a clean directory:

```bash
npm init -y && npm install stellar-vrf-sdk @stellar/stellar-sdk
# added 42 packages

node -e 'import("stellar-vrf-sdk").then(m => console.log(typeof m.VrfClient))'
# function
```

(Historical, at the time of 1.0.1.) The registry now reports `dist-tags.latest = 2.0.0`;
see the Status table and the evidence in section 3.

## Pre-flight (already verified)

| Check | Command | Result |
|---|---|---|
| JS builds against SDK v17.1.0 | `cd sdk/js && npm install && npm run build` | ✅ `tsc` clean |
| JS package contents correct | `cd sdk/js && npm publish --dry-run` | ✅ 8 files, public access |
| Rust tests pass | `cd sdk/rust && cargo test` | ✅ 11 + 1 passed |
| Rust crate packages | `cd sdk/rust && cargo publish --dry-run` | ✅ upload aborted by dry-run only |

## 1. Publish the JavaScript SDK

`stellar-vrf-sdk` is **unscoped**. `publishConfig.access = "public"` is kept in
`package.json` anyway, so it's harmless if the package is ever scoped again.
`prepublishOnly` rebuilds `dist/` so a stale build can't ship.

```bash
cd sdk/js
npm version minor --no-git-tag-version   # e.g. 2.0.0 -> 2.1.0 (also bump sdk/rust/Cargo.toml)
npm login
npm whoami                # confirm auth (E401 means not logged in)
npm publish --otp=<code>
```

Verify:

```bash
npm view stellar-vrf-sdk version
cd /tmp && npm install stellar-vrf-sdk @stellar/stellar-sdk
```

## 2. Publish the Rust SDK

```bash
cd sdk/rust
cargo login              # token from https://crates.io/settings/tokens
cargo publish --dry-run  # final check
cargo publish
```

Verify:

```bash
cargo search stellar-vrf-sdk
cargo add stellar-vrf-sdk     # in a scratch project
```

## 3. Release evidence — 2.0.0 (V1 contract)

Registry data from the npm registry and the crates.io API; install checks re-run
from empty directories on 2026-10-17 (Node v24.15.0).

| Field | Value |
|---|---|
| npm package | `stellar-vrf-sdk` (unscoped; `@stellar-vrf/sdk` does not exist and returns 404) |
| npm version / `dist-tags.latest` | `2.0.0` / `2.0.0` (published: 1.0.0, 1.0.1, 2.0.0) |
| npm URL | <https://www.npmjs.com/package/stellar-vrf-sdk> |
| npm publish timestamp (UTC) | 2026-09-24T19:13:11.722Z |
| npm `engines.node` | `>=22.12.0` |
| `npm install` verified from clean dir | ✅ `npm install stellar-vrf-sdk@2.0.0 @stellar/stellar-sdk` → `added 42 packages`; `VrfClient`, `deriveRangeFromBeta` exported, `Networks.MAINNET` defined, `deriveRandomInRange(requestId, min, max)` |
| crates.io crate | `stellar-vrf-sdk` |
| crates.io version (`max_version`) | `2.0.0` (published: 1.0.0, 1.0.1, 2.0.0) |
| crates.io URL | <https://crates.io/crates/stellar-vrf-sdk> |
| cargo publish timestamp (UTC) | 2026-09-24T19:12:49Z |
| `cargo add` verified from clean project | ✅ `cargo add stellar-vrf-sdk@2.0.0` → `Adding stellar-vrf-sdk v2.0.0 to dependencies` |

For a future release, add a new table like this one instead of editing it.
 
## 3.0 Version 3.x (V2 contract)

Published: 3.0.0 on 2026-12-06, 3.0.1 on 2026-12-15, on both registries. 3.x
targets the V2 contract only and is breaking against 2.x:

- request ids are no longer sequential (derived from requester + nonce);
- `VrfProof` has no `publicKey` (the key belongs to the request's epoch);
- `request` / `fulfill` events carry an epoch id;
- JS adds `deliver()`, `timeoutRefund()`, `emergencyRefund()`,
  `getRequestEpoch()`, `pendingCallback()`, `getFee()`, `getMaxFee()`,
  `pendingFeeChange()`;
- contract refusals are typed: `VrfContractError` (JS) and
  `VrfError::Contract` (Rust), with the tables `VRF_CONTRACT_ERRORS` /
  `CONTRACT_ERRORS`.

`scripts/set_contract.sh mainnet C…` writes the Mainnet contract id into both
SDK READMEs; run it before publishing for a new deployment.

## 3.1 Release evidence — 2.0.1
 
| Field | Value |
|---|---|
| crates.io crate | `stellar-vrf-sdk` |
| crates.io version (`max_version`) | `2.0.1` (published: 1.0.0, 1.0.1, 2.0.0, 2.0.1) |
| crates.io URL | <https://crates.io/crates/stellar-vrf-sdk> |
| cargo publish timestamp (UTC) | 2026-10-18T15:48:59Z |
| Release Summary | Updated Rust doc example and internal tests to active isolated Testnet contract `CD5K4NNY...`; explicit Read/verify-only scope in README; updated trust assumption docs |


## 4. README

`README.md` uses the plain `npm install stellar-vrf-sdk @stellar/stellar-sdk` and
`cargo add stellar-vrf-sdk` instructions. Keep them in sync with the published
names: the Pages workflow fails the deploy if a page still contains the old
`@stellar-vrf/sdk` name.
