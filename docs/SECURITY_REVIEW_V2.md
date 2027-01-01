# Stellar-VRF V2 — internal security review

Date: 2026-11-13. Scope: `soroban-contract/` (V2), `oracle-worker/`, the SDKs'
on-chain interface, `consumer-example/`, and the `v2_*.mjs` operator tools, at
the head of `v2/security-epochs`.

**This is not an independent audit.** It was carried out by the same AI
assistant (Claude) that wrote a large part of the V2 changes, so it cannot give
the assurance of a third-party review. It was done adversarially: every
function was read asking "who can call this, when, and what do they gain", and
each finding below is backed by a test or by a quoted line of the Soroban host
source. Not covered: the web pages, the HA/Redis infrastructure configuration,
operational key management, and formal verification.

## Summary

| ID | Severity | Finding | Status |
|---|---|---|---|
| H-1 | High | Requester could veto an output: a late `fulfill()` raced `timeout_refund()` | **Fixed** |
| M-1 | Medium | Worker handled requests one at a time; a few cheap requests delayed everyone else's | **Fixed**; capacity is now configurable (channel accounts) |
| M-3 | Medium (availability) | Only one `request()` could succeed per ledger | **Fixed** |
| M-2 | Medium (integration) | The output is public between `fulfill()` and `deliver()` | By design; **consumer rule documented** |
| L-1 | Low | `alpha` was not bound to the contract or network | **Fixed** |
| L-2 | Low | Admin ≠ operator was not re-checked when a rotation executes | **Fixed** |
| L-3 | Low | Worker's automatic `deliver()` could cost more than the request fee | **Fixed** |
| L-6 | Low | Known vulnerabilities in npm dependencies | **Fixed** |
| L-7 | Low | No operator tooling for cancellations, multisig or monitoring | **Fixed** |
| D-1 | Design | The admin could replace the code (upgrade), so "nobody can bias" depended on the admin | **Removed**: contract is immutable |
| L-4 | Low | Timelocks were counted in ledgers | **Fixed**: counted in seconds |
| L-5 | Low | Pending proposals never expire | Accepted, documented |
| I-1 | Info → fixed | Failures were untyped: every refusal looked the same on-chain | **Fixed**: numbered errors |
| D-2 | Design | The fee was fixed for the life of an immutable contract | **Changed**: admin-adjustable, capped, timelocked |
| I-2 … I-7 | Info | See below | Documented |

No finding allows forging an output, and none was found that lets the operator
choose between outputs.

## Findings

### H-1 — Requester veto through the fulfill / refund race (fixed)

Before: `timeout_refund()` became available to the requester 20 rounds after
the bound round, but `fulfill()` was still accepted after that. Transactions
are gossiped across the Stellar overlay before they are applied, and the
arguments of `fulfill()` contain the output. A requester running a node could
therefore watch a late fulfill transaction and, if it disliked the output,
submit `timeout_refund()` for the same ledger. Soroban's apply order inside a
ledger is pseudo-random, so the refund wins about half the time, at no cost
when it loses. Making the oracle late was cheap (see M-1). For a lottery whose
contract is the requester, this is the operator of the lottery biasing its own
draw.

Fix: the two windows are now disjoint. `fulfill()` is rejected once the
current drand round is past `required_round + TIMEOUT_ROUNDS`, which is exactly
the complement of the refund condition, so in any ledger at most one of the two
can succeed. `TIMEOUT_ROUNDS` was raised from 20 to 100 (5 minutes) to leave
room for an HA failover. A request that is not fulfilled in time can only be
refunded.

Tests: `test_fulfill_and_refund_windows_are_disjoint`,
`test_fulfill_after_window_rejected`, `test_late_valid_proof_cannot_beat_refund`.
Testnet drill: `oracle-worker/late_fulfill_check.ts`.

### M-1 — Serial request handling in the worker (fixed)

The listener awaited each request before starting the next. Every request waits
9–12 s for its drand round and then a ledger for its transaction, so throughput
was about 3–4 requests per minute and everything behind a burst was late. With
H-1 fixed, "late" means "expired", so an attacker could have made other users'
requests expire by sending a handful of its own (which are then refunded to it).

Fix: requests are handled concurrently (`WORKER_CONCURRENCY`, default 16).
Polling still waited for each batch to finish until 2027-01; see L-3 in
[`SECURITY_REVIEW_2026-12.md`](SECURITY_REVIEW_2026-12.md).
Only the on-chain submission is serialized, per signing account, because an
account's transactions need consecutive sequence numbers. The worker also skips
requests whose window has closed instead of paying for a doomed transaction.

One source account submits about one `fulfill()` per ledger (~12 per minute).
**Channel accounts (2026-12-01)** raise that: the contract requires the
operator's authorization, not that the operator sends the transaction, so
extra accounts listed in `CHANNEL_SECRETS` act as transaction sources and fee
payers while the operator signs a Soroban auth entry for each call. N channels
plus the operator give N + 1 fulfillments per ledger; nothing in the contract
changes. On Testnet, 15 requests submitted together were all fulfilled 20–32 s
after the burst started with 4 channels (5 per ledger), against 19–55 s for 8
requests without them.

What a channel key can do: spend its own XLM on fees. It cannot fulfill
without the operator's signature. What the operator signs: the worker does not
sign what the RPC's simulation returns on faith. It signs only when there is
exactly one auth entry, for the operator's own address, whose invocation is
byte-identical to the `fulfill(request_id, proof)` call the worker built
itself, with nothing nested under it; a malicious RPC cannot obtain a
signature for, say, a token transfer (`channels.test.ts`). The signed entry
expires after 24 ledgers and could at most be replayed to fulfill that same
request with that same proof.

A sustained flood beyond the configured capacity still expires requests; each
flooding request pays the fee if fulfilled, and is only refunded if not.

### M-3 — One request per ledger (fixed)

Before: request ids came from a global counter, and each request's storage
keys contain its id. A Soroban transaction must declare the storage keys it touches
when it is simulated. Two `request()` transactions simulated against the same
state both declare the keys of id `n + 1`; whichever is applied second is
assigned `n + 2`, touches keys it did not declare, and fails. So at most one
`request()` succeeds per ledger (~5 s), and everyone else in that ledger pays
a transaction fee for nothing and has to retry. V1 behaves the same way.

Measured on Testnet: 6 accounts requesting at the same time needed 15 failed
transactions and 28 s before all six requests were on-chain.

Consequences: a hard ceiling of about 12 requests per minute for the whole
contract, and a cheap way to keep other users out: one request per ledger
(0.2 XLM each, about 144 XLM per hour) makes most competing requests fail.

Fix: the id of a request is now
`first 8 bytes of sha256(domain ‖ requester ‖ requester's nonce)`. It depends
only on the requester, so requests by different accounts declare disjoint keys
and all succeed in the same ledger. Ids are no longer 1, 2, 3…. A collision
(about 2^-64 per pair) or a zero id advances the nonce, so it cannot block a
requester. The global counter is gone, and `request()` no longer writes the
contract instance entry. Two requests by the *same* account in one ledger
still need consecutive nonces, as any two transactions of one account do.

The worker's recovery no longer walks a counter: it lists the `request`
events of the last 600 ledgers and checks each id's markers. That is
sufficient because a request can only be fulfilled for 5 minutes.

Tests: `test_request_ids_do_not_depend_on_other_requesters`,
`test_request_id_collision_skips_to_next_nonce`; worker `reconcile.test.ts`.

### M-2 — The output is public before the consumer processes it (by design)

`fulfill()` stores and emits the output; `deliver()` runs `on_vrf` in a later
transaction. In between, everyone knows the output while the consumer's state
has not changed. A consumer that still accepts bets, entries or withdrawals
after it called `request()` can be exploited in that gap (also atomically, by a
contract that acts and then calls `deliver()` itself).

This is the price of keeping consumer code out of `fulfill()`, which is what
stops a callback from blocking or undoing a result. The operator always knew
the output before anyone else, so consumers already had to do this; V2 makes it
mandatory against everyone. Rule (now in `V2_SECURITY_MODEL.md`): **freeze
everything the outcome depends on before calling `request()`**.

### L-1 — `alpha` not bound to the deployment (fixed)

`alpha` was `sha256(request_id ‖ context ‖ round ‖ sha256(sig) ‖ epoch_id)`.
Two deployments sharing an oracle BLS key (testnet and mainnet, or two mainnet
instances) would produce the same output for the same tuple, so a result on one
could be read off the other. `alpha` now starts with a domain tag and the XDR
of the contract address, which also commits to the network.

Tests: `test_proof_for_another_deployment_rejected`; worker
`a different contract changes alpha`. Operational rule stays: one BLS key per
deployment.

### L-2 — Role separation after an admin transfer (fixed)

A rotation to operator X could be proposed, the admin role then transferred to
X, and the rotation executed, leaving admin = operator. `execute_key_rotation`
now re-checks. (An admin can always hold both keys off-chain; the check guards
against mistakes, not against a malicious admin.)

Test: `test_rotation_cannot_make_operator_equal_admin_after_admin_transfer`.

### L-3 — Cost of automatic delivery (fixed)

The worker pays for `deliver()`, and what `on_vrf` costs is up to the consumer.
The cap was 0.2 XLM on the whole transaction fee, i.e. the entire request fee.
It is now a cap on the resource fee (`DELIVER_MAX_RESOURCE_FEE_STROOPS`,
default 0.03 XLM); a more expensive callback is left for the consumer to
deliver. Set `AUTO_DELIVER=false` to never pay for callbacks.

### L-4 — Timelocks in ledgers (fixed, 2026-12-05)

The rotation and admin timelocks were ledger counts (2 880 ≈ 4 h and
8 640 ≈ 12 h at ~5 s per ledger). If the network closes ledgers faster, the
same counts mean less wall-clock time, and the contract cannot be changed
after deployment. This stopped being hypothetical with Protocol 30 ("Bell"):
CAP-88 records close times in milliseconds and states that consecutive
ledgers may share the same whole-second timestamp, which is the groundwork
for faster ledgers.

Fix: timelocks are measured in seconds of ledger close time
(`MIN_ROTATION_TIMELOCK_SECS` = 14 400, `MIN_ADMIN_TIMELOCK_SECS` = 43 200,
`MAX_TIMELOCK_SECS` = 2 592 000). A proposal stores the time from which it is
executable (`execute_after`), and execution compares it with the ledger
timestamp, like the fulfillment and refund windows already did (drand rounds).
`test_timelocks_count_time_not_ledgers` closes a million ledgers in one hour
(nothing is executable) and then lets the time pass within one ledger
(everything is).

Protocol 30's other changes were checked and do not affect the contract:
CAP-84 (muxed contract addresses) adds an address variant that is not accepted
where an `Address` is expected and cannot be a storage key; CAP-87 adds
ML-DSA verification and leaves the BLS12-381 functions and account
authorization unchanged. `ledger_timestamp` still returns whole seconds.
Every Testnet run in this document was on a protocol-30 network.

### L-5 — Proposals do not expire (accepted)

A pending rotation or admin transfer can be executed any time after its
timelock, however old. Both are visible on-chain (`pending_*` getters).
Monitor them; cancel what is not going to be executed.

### L-6 — Known vulnerabilities in dependencies (fixed)

`npm audit` reported a high-severity advisory in `follow-redirects` and a
moderate one in `smol-toml` (both pulled in by `@stellar/stellar-sdk`), plus
advisories in the test tooling. Neither runtime issue is reachable in the
worker as written (it sends no credentials to redirecting hosts and parses
no TOML), but the lockfiles were updated to fixed versions and CI now fails
on a high or critical advisory in runtime dependencies.

### L-7 — No tooling for governance incidents (fixed)

The contract had `cancel_admin_transfer`, but no operator tool called it, so
stopping a malicious proposal in an incident would have meant writing a script
under pressure. `v2_rotate.mjs` now has `cancel-admin-transfer` (and `cancel`
for rotations); `v2_admin_multisig.mjs` sets up
and checks the admin multisig; `v2_monitor.mjs` alerts on every pending
proposal. All were exercised on Testnet (below).

### D-1 — Code upgrade removed (design change, 2026-11-22)

The earlier build had `propose_upgrade` / `execute_upgrade` / `cancel_upgrade`
behind a 12 h timelock. Whatever the safeguards, new code can do anything, so
the property "no one can choose an output" held only if the admin was honest.
This was compared with other VRF services: Chainlink does not upgrade a
coordinator in place but deploys a new one per version and has consumers move
to it (see `V2_SECURITY_MODEL.md`).

The upgrade functions, the pending-upgrade state and the request pause are
removed. The constructor keeps an admin timelock parameter for admin transfers
(and, later, fee changes). Soroban can change a
contract's code only if the contract itself calls the host function
`update_current_contract_wasm`; `scripts/check_immutable_wasm.py` reads the
WASM import section and CI fails if that import (or an export named
`*upgrade*`) is present. A fix to the contract ships as a new deployment.

### D-2 — Adjustable fee (design change, 2026-12-01)

With the code immutable, a fee fixed at construction could only be changed by
deploying a new contract and moving every consumer. The admin can now propose
a fee; it executes after the admin timelock, never exceeds `max_fee` (fixed at
construction) and applies only to later requests. Each request stores the
amount it escrowed (`RequestFee`), and `fulfill()` / refunds move exactly that
amount, so no fee change can strand or overpay an open request
(`test_fee_change_applies_only_to_later_requests`,
`test_fee_change_cannot_touch_an_open_request_even_when_lowered_to_zero`,
`test_fee_change_rules`). A fee change cannot affect any output. A requester's
authorization covers an exact amount, so a change between simulation and
submission fails the request rather than charging more.

### Second pass and automated tools (2026-12-01)

A second review of the contract with fresh eyes (same reviewer, so still not
independent), looking for anything that could not be corrected after an
immutable deployment. It found no way to forge, choose or change an output.
It did find deployment mistakes the constructor accepted silently, and fixed
them:

| ID | Finding | Fix |
|---|---|---|
| R-1 | `round_offset` had no upper bound. A request can be neither fulfilled nor refunded before its bound round, so a mistyped offset would have locked every requester's fee for that long. | `MAX_ROUND_OFFSET` = 200 rounds (10 min); `RoundOffsetAboveMaximum` |
| R-2 | The timelocks had no upper bound. A huge value (a wrong unit, or one that overflows the addition) would have made key rotation, fee changes and admin transfer impossible for good. | a maximum of 30 days (now `MAX_TIMELOCK_SECS`); `TimelockAboveMaximum` |
| R-3 | A drand genesis in the future made the current round 0, so every request would have been bound to a round published years ago: its output computable before the request existed. | The constructor refuses a genesis after the ledger time; `InvalidDrandGenesis` |
| R-4 | Revoking the active epoch cancelled a pending rotation, forcing a full new timelock of downtime even when a rotation was minutes from executable. | The pending rotation is kept; the admin can still cancel it |
| R-5 | A callback request from an account (not a contract) could never be delivered and blocked `cleanup_proof` forever. | `request_with_callback` refuses a non-contract requester; `CallbackNotContract`. The JS SDK no longer offers a callback option |
| R-6 | One path (`reduce_uniform`, probability < 2^-128) still trapped without a numbered error. | `DerivationFailed` |
| R-7 | (From Scout.) Governance functions took a redundant `admin` argument. | Removed: the admin is read from storage and must authorize the call. `NotAdmin` (1001) is kept as a reserved number and no longer returned |

Also checked against the Soroban host source (soroban-env-host 26.1.3,
`crypto/bls12_381.rs`): a G1/G2 point has exactly one accepted encoding (the
compression and sort flags must be clear, the infinity flag requires all-zero
bytes, and a field element at or above the modulus is rejected), and the
pairing check verifies curve and subgroup membership of every input. So the
bytes of `gamma` and of the drand signature are unique, and `beta` and `alpha`,
which hash those bytes, cannot be varied by re-encoding a point.

Automated tools, run in CI by `security-scan.yml` on every change to the
contracts, weekly, and on demand:

**Scout** (CoinFabrik's open-source static analyzer with detectors written for
Soroban), version 0.3.17. First run on the VRF contract: 17 findings, all
resolved, so the run now fails on any finding.

| Detector | Count | What it was | Resolution |
|---|---|---|---|
| Integer overflow or underflow | 4 | `compute_current_round` and `reduce_uniform`. Each was guarded by an earlier check, and the release profile traps on overflow instead of wrapping. | Rewritten so that no step can overflow (`saturating_*`, `2^128 mod max` computed without `+ 1` on `u128::MAX`); the shared derivation vectors still pass |
| Unnecessary admin parameter | 10 | Every governance function took an `admin` argument and compared it with the stored admin before requiring its authorization. Not a vulnerability; a redundant argument. | R-7: the functions take no admin argument and read the admin from storage (`test_admin_functions_need_the_stored_admins_authorization`) |
| DoS, unexpected revert with storage | 3 | `push_back` on short in-memory argument vectors (2–3 elements), which the detector cannot tell from an unbounded stored vector. A crate-wide `allow` had been hiding this detector. | Vectors built with `vec![…]`; the `allow` is removed |

Consumer example: 2 integer-overflow findings (rewritten the same way) and 2
"emit an event when storage changes" suggestions (events added). Both
contracts now report zero critical, medium and minor findings, and the run
fails if that changes.

One "enhancement" remains and is not enforced: *use the latest version of
Soroban* (soroban-sdk 30.0.0 is published; the contracts pin 26.1.0). The pin
is deliberate. A contract built with SDK 26 runs on any network at protocol
26 or later, and everything in this review (tests, fuzzing, the host source
that was read, every Testnet run, on a protocol-30 network) was done with that
build. Moving to a new major SDK would restart that work and would tie the
WASM to the newest protocol; it is a decision for a later version, not a
defect of this one.

Scout itself could not be built at first: its dependency dylint clones
`rust-lang/rust-clippy` and checks out a branch `master`, which was renamed
to `main`. The workflow gives it a local mirror with that branch name.

**cargo-audit** (RustSec advisory database):

- Rust SDK lockfile: 8 advisories in TLS/HTTP dependencies (`rustls`,
  `rustls-webpki`, `tokio`, `url`, `rustix`), fixed by updating the lockfile.
- Contract and consumer example: 2 advisories (`crypto-bigint` 0.5 timing
  variability, `curve25519-dalek` 4 AVX-512 backend bug). Both crates come in
  only through `soroban-env-host`, the host the tests run the contract in.
  They are not compiled into the contract WASM, which the workflow verifies
  with `cargo tree --target wasm32v1-none -e normal` before it accepts the
  ignore entries in `.cargo/audit.toml`. No compatible fixed version exists.
- Informational notices (unmaintained `paste`, `chrono`; `heapless` 0.8 data
  structures that `stellar-strkey` does not use): no action.
- What these do not replace: a review by people who did not write the code.
  The Stellar Development Foundation's Soroban Audit Bank funds audits by
  professional firms for projects with a Stellar Community Fund award (a 5%
  co-payment, refundable); that is the realistic route to an independent
  audit for this project.

### Informational

- **I-1 Untyped errors (fixed, 2026-12-01).** The contract used to panic with
  strings, which the release WASM does not carry: on-chain every failure was
  `Error(WasmVm, InvalidAction)`, so a client could not tell "already
  fulfilled" from "window closed", and the worker's rule for which failures
  are final (matching on the panic text) never matched on a real network. This
  had to be fixed before deployment because the contract is immutable. Every
  refusal is now a `#[contracterror]` number (`Error(Contract, #N)`, starting
  at 1001 so it cannot be confused with the fee token's 1–13). A lookup of an
  unknown, refunded or cleaned-up request returns the precise reason
  (`RequestNotFound`, `AlreadyRefunded`, `ProofNotFound`, `ContextRemoved`).
  The SDKs and the web pages name and explain the errors; the worker classifies
  `fulfill()` failures by number. Tests: `test_error_codes_are_stable`,
  `test_callers_get_the_precise_reason`,
  `test_late_fulfill_reports_window_closed_and_refund_reports_already_refunded`,
  and one test per client that compares its table with the Rust enum.
- **I-2 No re-entry.** Soroban prohibits contract re-entry, so `on_vrf` cannot
  call back into the VRF contract (for example to request the next draw or to
  call `derive_random_in_range`). Derive locally (see `consumer-example`) and
  request again in a separate transaction.
- **I-3 Proof cleanup.** The operator may remove the stored proof of a
  fulfilled request (after delivery). The proof stays in the fulfill
  transaction; `get_beta` keeps working.
- **I-4 Admin powers.** The admin can rotate keys (applies only to later
  requests) and can cancel pending results of an epoch by revoking it
  (visible, refundable, stops the service until a rotation executes). It
  cannot change a result and cannot replace the code (D-1). Use a multisig and
  monitor `propose_rot`, `epoch_revkd`, `propose_adm`.
- **I-5 Ledger close time.** The bound round is 9–12 s after the request
  ledger's close time. Validators choose close times; a stalled network plus a
  malicious nomination leader could close a ledger with an old timestamp and
  bind a request to an already published round. Not exploitable without
  controlling consensus leadership.
- **I-6 Withholding.** The operator can decline to fulfill, and it can compute
  the output a few seconds before publishing it (once the drand round is out).
  It cannot choose an output, but a consumer that re-requests after a refund
  gives it a re-roll. Consumers must cancel the event instead. This is the same
  position as Chainlink VRF and Pyth Entropy. Removing it needs several
  independent operators sharing one threshold BLS key (as Supra dVRF and ARPA
  do); the contract would verify such a key unchanged, since a threshold BLS
  signature is an ordinary BLS signature.
- **I-7 Fee token.** The constructor accepts any token address. The worker
  refuses anything but native XLM on Mainnet.

## Verified properties

- **Unique output per request.** `pairing_check` deserializes every point with
  on-curve and subgroup checks (`soroban-env-host` 26.1.3,
  `checked_g1_vec_from_vecobj` / `checked_g2_vec_from_vecobj`) and rejects
  non-canonical encodings (flag bits, field elements ≥ p:
  `validate_point_encoding`). So `gamma` and the drand signature each have one
  accepted byte string, and `beta` and `alpha` are functions of those bytes.
- **Unambiguous `alpha` pre-image.** `context` is the only variable-length
  field and lies between fixed-length fields.
- **Domain separation.** drand, VRF and proof-of-possession use different
  hash-to-curve DSTs; the PoP message binds contract, epoch and key.
- **Authorization.** `fulfill` requires the operator of the request's epoch;
  governance requires the stored admin; `request` requires the requester, and
  callbacks can only target the requester's own `on_vrf`.
- **State machine.** A request ends in exactly one of fulfilled / refunded.
  `Fulfilled` and `Refunded` are persistent entries, which Soroban archives
  rather than deletes, so an expired flag cannot read as "absent".
- **Key epochs.** A request is verified against the key that was active when it
  was created; rotation and revocation cannot change the output of a pending
  request (`test_new_key_cannot_fulfill_old_epoch_request`, Testnet rotation).
- **Re-entrancy.** Prohibited by the host; effects precede the callback in
  `deliver` regardless.
- **Arithmetic.** Counters use checked arithmetic; round arithmetic saturates.

## Testnet check of the fixes

Deployments on 2026-11-13/14 (builds with the upgrade path, before D-1) and
2026-11-22 (immutable build, last section).

Build with H-1, L-1, M-1 fixed
(`CBECNOM3XBHSSXT6WD42BIR3TNGHPM75TQAMO7O4NRBHVUNWIBPALTEO`):

- **H-1:** a request was left unfulfilled. The same valid proof simulated
  `fulfill()` successfully inside the window (current round 33935268, window
  end 33935364) and was rejected after it (round 33935371). The refund then
  went through: `6620b72007b105e0e4baecc57c881c4bab23f7990ef653afe9604254a7b8f4d7`.
- **M-3 found:** 6 accounts requesting at once needed 15 failed transactions
  and 28 s.

Build with M-3 fixed as well
(`CBHH55DIDMHEKKDC6SUNRGLHHXWGIPQQ6SDW26YBGI72YYBHKXZN7UDW`,
WASM `d87aa3cd…541f3012`):

- **M-3:** 8 accounts requesting at once: all 8 requests on-chain in 4.6 s,
  0 failed transactions.
- **M-1:** those 8 were fulfilled 19–55 s after the burst started (one
  `fulfill()` per ledger from the single operator account), with no
  sequence-number errors.
- **Recovery:** a request made while the worker was stopped was found by
  event-based reconciliation after the restart and fulfilled 13.5 s later.
- **L-1:** all of these use the contract-bound `alpha`.

Final build, deployed by a **2-of-3 multisig admin**
(`CBNBURMFR2F7YTIZRAXCJTRU7ICNPHOLEJ7QSPDWVE5W5MGQIX52HZRA`, same WASM
`d87aa3cd…541f3012`, 2026-11-14):

| Check | Result |
|---|---|
| Admin converted to 2-of-3, master key disabled (`v2_admin_multisig.mjs`) | `f2f15ac499c6fbd61d8bff0d7f43776fa072e7553e4d4a7188d8b6029443019b`; `--check` passes |
| Deploy with one signer | rejected (`tx_bad_auth`) |
| Deploy with two signers | `f931e5d2fa34a6dee6b22bd5c94ce8c82ed4d0de94130e8b9589441b29494625` |
| Propose rotation with one signer | rejected (`tx_bad_auth`) |
| Propose rotation with two signers | `0096d143038ba6b18a0b2a7aeefd3db74f54891b5b975c248e18a52df6f3edb9` |
| Deadline drill: valid proof after the window | rejected; refund `f60736f92e4bb16ecceeee3c6c31350ff93fdbc30d89c11cfba2e55f1644ec92` |
| Plain request via the JS SDK | fulfilled after 21.9 s; on-chain derivation = SDK offline value |
| Consumer callback request | fulfilled (58.46M CPU), then delivered in a separate transaction `68ba2e0f71780187f8ea916be3d6c3ba30f6043ba65ece2dc0012e3660b7a747`; consumer stored its sample |
| Upgrade proposed | `95a3c4a0f44c7c2e18fa9e66c98dd2647675592b3899a925193e09841ec1e935`; `request()` refused while pending; execute before the timelock refused; monitor raised the alert |
| Upgrade cancelled | `1546676ddb0bdff7d38776647e5941c19cf543059b584bbfda65f859812b74c4`; `request()` accepted again |
| `v2_monitor.mjs` | reported the pending rotation, the pending upgrade and the short TTL of a fresh Testnet contract |

Key rotation on this build, after its timelock:

| Check | Result |
|---|---|
| Request made before the rotation (worker stopped) | bound to epoch 1 |
| Execute rotation with one signer | rejected (`tx_bad_auth`) |
| Execute rotation with two signers | `a94f186e59c5b176689c6f9b6c9ff5812561aed166bcb0acb3d62cf0fce9c852`; epoch 2 active |
| Worker restarted with the new keys as current and the old as previous | event-based reconciliation found the epoch-1 request and fulfilled it with the **previous** keys |
| New request | bound to epoch 2, fulfilled with the **current** keys after 19.4 s |

Immutable build (D-1), deployed by the same **2-of-3 multisig admin**
(`CANXPYUDPVX4CEKKVIJLMFARD7DDA3VKLPG3WN3ACQ5SLL44WGEHQUP5`, WASM
`5471a482…eb5f2b3`, 2026-11-22):

| Check | Result |
|---|---|
| Deploy with one signer | rejected (`tx_bad_auth`) |
| Deploy with two signers | `94e1242adf7d74d741c85ccecb63b348e7733ee28048fb981d4b15fcb93b948e` |
| Code the network runs | WASM fetched from the chain by the instance's hash: byte-identical to the build; `check_immutable_wasm.py` passes (no `update_current_contract_wasm` import) |
| `propose_upgrade` / `execute_upgrade` called | refused by the host (`Error(WasmVm, MissingValue)`: no such function) |
| Plain request via the JS SDK | fulfilled after 26.3 s (`e7e2b835d7ac6cdba15084ec83272c7e7ae3f9e468f04268b801964604dac962`); on-chain derivation = SDK offline value |
| Consumer callback request | fulfilled (58.37M CPU, `0090008051e557e40d7b9deac92846f337a6a0fb3a2811c2c137f088fc304dc1`), then delivered separately (`040613f1f378239cd2bb98e45db4aebd4d54a39b4692a914f0c917bce61650a5`); consumer stored its sample |
| Rotation proposed / cancelled with two signers | `7d731cedd999f49d52c454ccd5bb8618505c193a144af31ea40eb7f29601474d` / `ed0d0643523482dc3973d3f6765e30cc5f433040b9c00393766fe1594844ab10`; monitor raised the pending-rotation alert |

Final build (typed errors, adjustable fee), same **2-of-3 multisig admin**
(`CDBTBK5PDMRDPG4YWNAURU74C3FU2GABFCJBNJ3RLJV7LHS3D742DP3C`, WASM
`03d59e42…a072f6`, 2026-12-01). Fee governance and the consumer callback were
run on the build just before it (`CCGX5KMU…5LF3O`, WASM `c17c5ce4…fc93e7`),
which differs only in the errors returned for unknown, refunded and
cleaned-up requests.

| Check | Result |
|---|---|
| Deploy with two signers | `d0c8564404ddff73baa9a44b38b782417a5527d94118fb8dcb26babdd82d394d` |
| Plain request via the JS SDK | fulfilled after 19.5 s; on-chain derivation = SDK offline value |
| Errors as a client sees them (JS SDK) | unknown id → `RequestNotFound` #1030; refund inside the window → `TimeoutNotReached` #1060; deliver before fulfillment → `NotFulfilled` #1033; refund after fulfillment → `AlreadyFulfilled` #1031; deliver without a callback → `NoPendingCallback` #1050 |
| Web pages in a real browser (Chromium) against this contract | playground: request → result, proof explorer with the epoch key, verify, offline derivation = on-chain; dashboard: events listed; integration guide: live demo; no JavaScript errors; the pinned `@stellar/stellar-sdk` 17.4.0 passes its SRI hash |
| Consumer contract with callback (`c17c5ce4…` build) | fulfilled `8d29604c8dbd0243159f11d8556bf92c9374bb73f4f25016f91430016eb4f19f`, delivered `4c12426bde97349c8367dcbb633dd0215cca10db0056167c5b09b293968a25b8`; consumer stored its sample |
| Fee change proposed with one signer | rejected (`tx_bad_auth`) |
| Fee change above `max_fee` | refused, `FeeOutOfRange` #1006 |
| Fee change proposed with two signers | `981e64fd49005152a68381cffea017d4b188f98f49dfb267dfe98df4a5b3591c`; `execute` before the timelock refused (`TimelockNotElapsed` #1072); monitor raised the alert |
| Fee change cancelled | `9d3508b787997ce0bb7b6c1ab9bcb9c612da4bb51028503fd806d32d30b2ca2a`; fee unchanged |
| Code the network runs | WASM fetched from the chain: byte-identical to the build, no `update_current_contract_wasm` import |

Not run on Testnet: executing a fee change (the timelock is at least 12 h); it
is covered by the unit tests above.

Build with the second-pass fixes (R-1 … R-7), same 2-of-3 multisig admin
(`CBMC2WVZUKLXP2NJU7DF2TAJ5UOF3CRMGDIU2M2OOWFHQGT67CHQEFZP`, WASM
`2ea300f1…7762aa`, 2026-12-01). This is the build Scout reports clean.

| Check | Result |
|---|---|
| Deploy tool with `ROUND_OFFSET=201` | refused before any transaction |
| Deploy with two signers | `b66d1873696209007d5f2bab5d210ebe3efa517d1cdd6500e3f0cc607c805daa` |
| Plain request via the JS SDK | fulfilled after 19.6 s; on-chain derivation = SDK offline value |
| 10 requests at once, worker with 4 channel accounts | all fulfilled within 31 s of the burst starting; no error in the worker log |
| Consumer contract with callback | fulfilled, then delivered in a separate transaction `71e36ad01060930fd7a35a6002a483adc0e9813219b3f59cfd1e92f5e31a2db8`; consumer stored its sample |
| Governance call with one signer (no admin argument any more) | rejected (`tx_bad_auth`) |
| Key rotation proposed (two signers) | `4531688993c62b8fb61f00306a55b6a34a766572511576cc9b8f3c2252402029`; execute before the timelock refused (`TimelockNotElapsed` #1072) |
| Fee change proposed (two signers) | `0249f1c3d445b4b7e218be5da6b04ab75714e5700f509927a6f518d48f72eee7`; execute before the timelock refused (#1072) |
| Monitor | alerts for the pending rotation and the pending fee change; channel balances read |

Key rotation executed on this deployment after its 4 h timelock (2026-12-01):

| Check | Result |
|---|---|
| Request made before the rotation (worker stopped) | `3260365770147254588`, bound to epoch 1 |
| Execute rotation with one signer | rejected (`tx_bad_auth`) |
| Execute rotation with two signers | `0882133f5d3cba1fddfef4168574ce0a5ca1f31755eacc7bc57d80d3a877c215`; epoch 2 active |
| Worker restarted with the new keys as current, the old as previous, 4 channel accounts | found the epoch-1 request and fulfilled it with the **previous** keys: `2b1c683821ba2373d6854b78afc7ad686d6c18888968e24b50163eed22ec969e` |
| New request | `9475490499846462177`, bound to epoch 2, fulfilled with the **current** keys after 19.4 s: `f08c94e457c4a9744a62a4e1d3962876b07b9c813da8b6ed09dddbae8ccfa36e` |

Fee change executed on this deployment after its 12 h timelock (2026-12-02):

| Check | Result |
|---|---|
| Request made before the change (worker stopped) | `4694301129102900216`; `request_fee` = 2 000 000 |
| Execute the fee change with one signer | rejected (`tx_bad_auth`) |
| Execute with two signers | `d34760b40e1cb953c4ca429b14fe3a4ff870546db39ce22ed373b2ac91aae823`; `fee()` = 3 000 000 |
| Request made after the change | `6430599622408020553`; `request_fee` = 3 000 000, while the earlier request still shows 2 000 000 |
| Worker started; both fulfilled | `01a4f4e3128274ec8bd141eb470948bccdf3e69ec477ad0451dd1287ebfac5db` (old fee) and `b55f5f0e21081418b38d7bcad418709fc8e7a638ad7497753360dd735c85a577` (new fee) |
| Operator balance | rose by exactly 0.5 XLM (0.2 + 0.3; the network fees were paid by channel accounts); `request_fee` of both is cleared |

Build with time-based timelocks (L-4), same 2-of-3 multisig admin
(`CA47FNOSB545LEF4LCP43XCETHVNH5EZF47HLAYWXYI5JKWDJLKFHJVD`, WASM
`e8078063…dc0a22`, 2026-12-05, protocol-30 Testnet). This is the build
intended for Mainnet.

| Check | Result |
|---|---|
| Deploy tool given the old `ROTATION_TIMELOCK_LEDGERS` | refused before any transaction |
| Deploy with two signers (4 h / 12 h timelocks) | `0899565dc468109fe393aae9b8ba2b025cd6a5bb180343e49dc2801319518aa2` |
| Plain request via the JS SDK | fulfilled after 17.6 s; on-chain derivation = SDK offline value |
| 8 requests at once, worker with 4 channel accounts | all fulfilled within 25 s of the burst starting; no error in the worker log |
| Consumer contract with callback | fulfilled, then delivered in a separate transaction `d36e01b44c99ea9a1567db89f5104ab0611402084245676df235a87e1875962a`; consumer stored its sample |
| Governance call with one signer | rejected (`tx_bad_auth`) |
| Key rotation proposed (two signers) | `caece61d680b7af858bdcbae6b537f6333af023cea26d8829a3e096e7ab3e7d2`; `execute_after` = proposal time + 14 400 s exactly; execute before it refused (`TimelockNotElapsed` #1072) |
| Fee change proposed (two signers) | `4ac13d8f4c1e724a066d5393aee5cab3d53c94423723099e73ab0ed4b544ecd5`; `execute_after` = proposal time + 43 200 s exactly; execute before it refused (#1072) |
| Monitor | reports both proposals with the time left and the UTC time they become executable |

Key rotation executed on this deployment after its 4 h timelock (2026-12-06):

| Check | Result |
|---|---|
| Request made before the rotation (worker stopped) | `3260365770147254588`, bound to epoch 1 |
| Execute the rotation with one signer | rejected (`tx_bad_auth`) |
| Execute with two signers | `b01036d7745eb89fb74d5648c6994f6ac03c7361e2ee09044e6a4f3f46ebdebf`; epoch 2 active |
| Worker started with the epoch-2 operator and the epoch-1 operator as its predecessor | the epoch-1 request was fulfilled by the epoch-1 operator: `21c03e6ec6b069a139a2bf515b3077cf1f5525580ffe59f654870f3276d4a519` |
| Request made after the rotation | `9475490499846462177`, bound to epoch 2; fulfilled by the epoch-2 operator after 15.0 s: `931e6a1480bf32f6a2aeaff415d7b7fe1ef9ecd222599d3f102bd6b98547b7b7` |
| Worker log | no error |

Fee change executed on this deployment after its 12 h timelock (2026-12-06):

| Check | Result |
|---|---|
| Request made before the change (worker stopped) | `4694301129102900216`; `fee()` = 2 000 000, `request_fee` = 2 000 000 |
| Execute the fee change with one signer | rejected (`tx_bad_auth`) |
| Execute with two signers | `ae322665feceff131e216fb93c95d485785c413f4450701f1a7001dae2f443d4`; `fee()` = 3 000 000 |
| Request made after the change | `6430599622408020553`; `request_fee` = 3 000 000, while the earlier request still shows 2 000 000 |
| Worker started; both fulfilled | `0db50b2cfef3b0673a87faaccc71612c36d82265ccd99744195438bf6751f573` (old fee) and `d32bb72c5c640c19fba599faea6ebe02cdd36acce7767047de6cdd654d0e524b` (new fee) |
| Operator balance | rose by exactly 0.5 XLM (0.2 + 0.3; the network fees were paid by channel accounts); `request_fee` of both is cleared |

The request ids equal those of the same test on the earlier deployment: an id
is derived from the requester and its request count in that contract, not from
the contract's address, so ids are unique only within one contract (the same
account made the same number of requests in both tests).

Reproducible release build (B-1, found when PR #29 was merged). The hash CI
printed for the merged commit (`cc6a314f…1948`) differed from the build of the
same commit on another machine (`e8078063…0a22`, the one deployed above):
rustc embeds the absolute path of the cargo registry in the WASM, so the
launch checklist's "your hash equals CI's" could not be met. The two files
differ only in those path strings. `scripts/build_release_wasm.sh` now remaps
the paths; CI builds with it and uploads the WASM as an artifact; the deploy
tool refuses on Mainnet a WASM whose hash is not the `WASM_SHA256` it is given.

| Check | Result |
|---|---|
| Same commit, two different repository paths and cargo homes, with the script | same hash `776135101f817a851ed11112b5753ad230f3285c91b176e8955dc406cf9aa9e1` |
| Same two builds without the script | two different hashes |
| Deploy tool on Mainnet without `WASM_SHA256`; on Testnet with a wrong one | refused before any transaction |
| Testnet deploy of the reproducible build (two signers) | `CDW6QAFBQTHHEG2JIEYMZIRTQA6BEFCSO5X5ICV3VN4MSBGCWUIRYIUI`, upload `854593650dd189fc154a6940dd62a5e4159ba00a6069132a4c525a4bc7a2db1c` |
| Request on it | `720703781338122695` fulfilled after 19.2 s: `196dfa8c44d97017b45c2018182e21f711f5efafe922d51d43c2ed2c332d7a84`; no error in the worker log |

## What would still be worth an outside look

An independent review of the same code.
