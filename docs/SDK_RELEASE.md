# SDK releases

Both SDKs are published under the unscoped name `stellar-vrf-sdk`, on
[npm](https://www.npmjs.com/package/stellar-vrf-sdk) and
[crates.io](https://crates.io/crates/stellar-vrf-sdk). The latest version is
**3.0.1** on both.

**3.x is for the live V2 contract** (Mainnet `CBJT2EP7…DQNNU`). 1.x and 2.x are for
the V1 contract and do not work with V2.

## Versions

Dates are from the two registries, checked on 2027-01-02. They are the same on both.

| Version | Published | Changes |
|---|---|---|
| 3.0.1 | 2026-12-15 | SDK fixes of [`SECURITY_REVIEW_2026-12.md`](SECURITY_REVIEW_2026-12.md): the JS SDK checks what it signs and caps the total fee; the Rust SDK has HTTP timeouts and refuses plaintext RPC to remote hosts |
| 3.0.0 | 2026-12-06 | V2 contract; breaking, see below |
| 2.0.1 | 2026-10-18 | Documentation and test updates |
| 2.0.0 | 2026-09-24 | V1 contract; breaking, see below |
| 1.0.1 | 2026-09-22 | JS: `Networks.MAINNET` was `undefined` in 1.0.0 |
| 1.0.0 | 2026-09-21 | First release |

### 3.0.0

- Request ids are not sequential: they come from the requester and its nonce.
- `VrfProof` has no `publicKey`: the key belongs to the request's epoch.
- `request` / `fulfill` events carry an epoch id.
- JS adds `deliver()`, `timeoutRefund()`, `emergencyRefund()`,
  `getRequestEpoch()`, `pendingCallback()`, `getFee()`, `getMaxFee()` and
  `pendingFeeChange()`.
- Contract refusals are typed: `VrfContractError` (JS) and `VrfError::Contract`
  (Rust), with the tables `VRF_CONTRACT_ERRORS` / `CONTRACT_ERRORS`.

### 2.0.0

- `deriveRandomInRange` / `derive_random_in_range` no longer take a `context`: a
  caller could choose it after seeing `beta` and grind the output.
- New: `deriveRangeForDomain`, `getBeta`, and offline functions that match the
  contract byte for byte (`deriveU64FromBeta`, `deriveRangeFromBeta`,
  `deriveRangeForDomainFromBeta`, `reduceUniform`), with the same functions in Rust.
- `deriveRandomFromBeta` is deprecated. It now uses 128 bits of `beta`, so its
  output differs from 1.x.
- A range that covers all of `u64` is refused with a clear error.
- Rust: `requester` in events is a valid StrKey address.

## Publishing a release

1. Set the same new version in `sdk/js/package.json` and `sdk/rust/Cargo.toml`.
2. For a new deployment, run `scripts/set_contract.sh mainnet C…`. It writes the
   contract id into both SDK READMEs.
3. Test and check the package contents:

   ```bash
   cd sdk/js   && npm ci && npm test && npm publish --dry-run
   cd sdk/rust && cargo test && cargo publish --dry-run
   ```

4. Publish with the maintainer's credentials:

   ```bash
   cd sdk/js   && npm login && npm publish --otp=<code>
   cd sdk/rust && cargo login && cargo publish
   ```

5. Install both from an empty directory, then add a row to the table above:

   ```bash
   npm install stellar-vrf-sdk @stellar/stellar-sdk
   cargo add stellar-vrf-sdk
   ```

The Pages workflow fails if a page still uses the old name `@stellar-vrf/sdk`.
