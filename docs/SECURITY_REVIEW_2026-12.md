# Stellar-VRF V2 — AI-assisted adversarial security review and harness verification

Date: 2026-12-15. Code reviewed: `main` at `fadfd74`. Scope: the V2 contract
(`soroban-contract/`), `consumer-example/`, the oracle worker
(`oracle-worker/src/`), the operator scripts (`v2_*.mjs`), both SDKs, the web
pages, the worker's Dockerfile and the scheduled Mainnet workflows.

**This is not an independent audit by a third-party security firm.** The
review was done by an AI model (Gemini). Each finding was then checked against
the code by a second AI assistant (Claude), which also wrote the fixes: the
check is recorded under each finding, and where it disagrees with the review's
severity both ratings are given. Tooling run on the same code: CoinFabrik
Scout 0.3.19 (CI) and `cargo-audit`; both reported no issues above
"enhancement" level.

All findings below were fixed in [PR #40](https://github.com/NibrasD/Stellar-VRF/pull/40)
(merged as `69cc8e7`) and released before this report was published:

- Mainnet oracle workers (primary and standby) run `69cc8e7` since 2026-12-15.
- `stellar-vrf-sdk` **3.0.1** is on npm and on crates.io.
- The deployed contract (`CBJT2EP7…DQNNU`) needed no change: it is immutable,
  and no finding affects it beyond L-1 (no impact, see below).

## Summary

| ID | Review severity | Our assessment | Component | Finding | Status |
|---|---|---|---|---|---|
| C-1 | Critical | Medium | oracle-worker | `deliver()` signed whatever authorization the RPC simulation returned | **Fixed** in PR #40, deployed |
| H-1 | High | Medium | sdk/js | `VrfClient.submitTx()` signed RPC-returned authorization; no total-fee cap | **Fixed** in PR #40, v3.0.1 |
| M-1 | Medium | Low/Medium | oracle-worker | Fee guard cached `FeeAmount` forever (V2 can change it) | **Fixed** in PR #40, deployed |
| M-2 | Medium | Low | oracle-worker | `deliver()` skipped the balance floor and leadership re-check; 0.1 XLM inclusion bid | **Fixed** in PR #40, deployed |
| M-3 | Medium | Low | v2 operator scripts | Deploy/rotation scripts signed RPC-returned authorization without checking it | **Fixed** in PR #40 |
| L-1 | Low | Info | contract | `cancel_*` entrypoints do not extend the instance TTL | Accepted (no impact; contract is immutable) |
| L-2 | Low | Low | consumer-example | `refund_sample()` waited for the timeout even after an epoch revocation | **Fixed** in PR #40 |
| L-3 | Low | Low | oracle-worker | Listener does not poll again until a whole batch of requests is handled | Open (planned) |
| L-4 | Low | Info | v2 operator scripts | Small modulo bias in `randomBlsSecret()` | **Fixed** in PR #40 |
| I-1 | Info | Not a vulnerability | oracle-worker | Direct (non-channel) `fulfill()` did not inspect auth entries | Hardened in PR #40 |
| I-2 | Info | Info | oracle-worker | Redis client ignored an ACL username in `REDIS_URL` | **Fixed** in PR #40 |
| I-3 | Info | Info | sdk/rust | No HTTP timeout; plaintext `http://` RPC allowed | **Fixed** in PR #40, v3.0.1 |
| I-4 | Info | Info | Docker, CI | Dev dependencies in the runtime image; `npm ci` without `--ignore-scripts` | **Fixed** in PR #40 |
| I-5 | Info | Info | fuzzing | Fuzz targets do not exercise V2-only paths | Open (planned) |
| I-6 | Info | Info | sdk/rust | A test failed on Windows CRLF checkouts | **Fixed** in PR #40 |

No finding allows forging a VRF output, choosing between outputs, or taking
funds held by the contract.

## Findings

### C-1 — worker `deliver()` signed RPC-returned authorization (fixed)

`deliver(id)` runs the consumer's `on_vrf`, which is arbitrary contract code.
The worker sent `deliver()` from the operator account and signed the
transaction after `assembleTransaction()` without looking at the
authorization entries the simulation returned. If `on_vrf` called, for
example, the XLM token's `transfer(from = operator, …)` and the simulation
recorded that authorization, the envelope signature would authorize it as a
source-account credential, and the operator account could be drained.

Our check: the code defect is real, but the drain did not work against a
standard RPC. Simulation in the RPC's default `record` mode refuses an
authorization that is not tied to the root invocation (Soroban host
`auth.rs`, "authorization not tied to the root contract invocation"), and the
transfer would be nested under `deliver → on_vrf`. A host-level proof of
concept confirmed both sides: with root-only recording the transfer fails and
the balance is unchanged; with non-root recording allowed it succeeds. So the
protection depended only on the RPC's behavior (a malicious RPC, or one in
`record_allow_nonroot` mode, would have exposed the account). Rated Medium.

Fix: the worker refuses to sign `deliver()` when the simulation asks for any
authorization, and checks that the assembled transaction carries none. Tests:
`oracle-worker/src/deliver.test.ts`.

### H-1 — JS SDK signed RPC-returned authorization (fixed in 3.0.1)

`VrfClient.submitTx()` (used by `request`, `deliver`, `timeoutRefund`,
`emergencyRefund`) had the same pattern as C-1, and did not bound the total
fee after `assembleTransaction()`. Same severity reasoning as C-1.

Fix: `deliver` accepts no authorization; `request` accepts only its own call
plus the fee transfer from the caller to the VRF contract; refunds accept only
their own call. New option `maxTotalFee` (default 0.5 XLM) caps the signed
fee. Tests: `sdk/js/test/auth.test.mjs`.

### M-1 — fee guard cached `FeeAmount` forever (fixed)

The worker's economic guard assumed the fee was immutable (true in V1). In V2
`execute_fee_change()` can change it, so after a change a running worker could
treat requests as paid or unpaid wrongly until restarted.

Fix: each request is priced by its own escrowed fee (`RequestFee(id)`);
`FeeAmount` is re-read after 60 s as a fallback. Tests: `feeGuard.test.ts`.

### M-2 — `deliver()` spend and leadership (fixed)

`deliver()` did not check the balance floor, did not re-check leadership
right before signing, and bid the same 0.1 XLM inclusion fee as `fulfill()`.

Our check: the cost was bounded (resource fee capped at 0.03 XLM; a duplicate
send by a stale leader fails in simulation). Rated Low.

Fix: own inclusion fee (`DELIVER_INCLUSION_FEE_STROOPS`, default 0.01 XLM), a
total-fee cap, and both checks right before signing.

### M-3 — operator scripts signed RPC-returned authorization (fixed)

`v2_lib.mjs::simulateSignSubmit()` signed every address-credential entry the
RPC returned for a key it held (admin or new operator) without checking what
it authorized. Exposure required a malicious RPC during a governance ceremony.

Fix: every entry, source-account entries included, must authorize exactly the
expected call (`contractCallInvocation`, `deploymentInvocations`) before any
key signs. Tests: `oracle-worker/src/v2lib.test.ts`.

### L-1 — `cancel_*` entrypoints do not extend the instance TTL (accepted)

`cancel_key_rotation`, `cancel_fee_change` and `cancel_admin_transfer` do not
call `bump_instance()`. No impact: the weekly keeper workflow and every other
entrypoint extend the instance. The contract is immutable, so this would only
change in a future contract version.

### L-2 — consumer example waited for the timeout after a revocation (fixed)

`refund_sample()` only called `timeout_refund()`, which fails for 5 minutes
even when the request's key epoch was already revoked. It now tries
`emergency_refund()` first. (Anyone could already call `emergency_refund()`
directly.)

### L-3 — listener head-of-line blocking (open)

The listener waits for a whole batch of requests before polling again, so one
slow request can delay the next batch. Worst case: requests are fulfilled late
or refunded. Planned as a separate change.

### L-4 — bias in `randomBlsSecret()` (fixed)

256 random bits were reduced modulo the 255-bit group order. Replaced with
rejection sampling.

### I-1 to I-6

- **I-1** (not a vulnerability): when the operator sends `fulfill()` itself,
  its authorization is the envelope signature. Hardened anyway: the
  simulation's entries must authorize exactly this `fulfill()`. Checked against
  the last Mainnet fulfill before deployment.
- **I-2**: `AUTH user password` is sent when `REDIS_URL` has a username.
- **I-3**: the Rust SDK has 10 s connect / 30 s request timeouts and refuses
  plaintext `http://` to non-loopback hosts (breaking for such setups; use
  `https://`).
- **I-4**: the runtime image keeps production dependencies only; the scheduled
  Mainnet workflows install with `--ignore-scripts`.
- **I-5** (open): extend the fuzz targets to `deliver()`, revocation,
  emergency refunds, key rotation and fee changes.
- **I-6**: the Rust SDK test now works on CRLF checkouts.

## Areas the review found clean

BLS12-381 and drand verification in the contract (subgroup, infinity and
encoding checks; `alpha` bound to deployment and network; disjoint fulfill and
refund windows; unbiased range derivation), the Rust SDK's XDR decoder bounds,
output escaping and SRI hashes in the web pages, and SHA-pinned GitHub
Actions.

See also the earlier internal review: [`SECURITY_REVIEW_V2.md`](SECURITY_REVIEW_V2.md).
