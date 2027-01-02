# Stellar-VRF V2: security model and operations

This describes the contract on `main` (V2). It is **live on Mainnet** since
2026-12-06 at `CBJT2EP7R2TQKK7BUD7TGINBK75VJEMFPFJBQBS2KSGWS4RZMQKDQNNU` (deployment record:
[`deployed.v2.mainnet.json`](../oracle-worker/deployed.v2.mainnet.json)); the
launch steps are in [`MAINNET_LAUNCH.md`](MAINNET_LAUNCH.md). The first version of the contract
(V1) is kept on the `v1` branch.

## Compared with the first version (V1)

| | V1 | V2 |
|---|---|---|
| Who can bias a pending request | the oracle account (rotate keys / drand key) | **nobody**: each request is bound to the key epoch active when it was created, and the drand key is fixed |
| What a stolen operator key can do | choose outputs | delay or withhold only |
| Key rotation | instant, by the oracle itself | admin only, 4 h minimum timelock, BLS proof of possession |
| drand key | rotatable by the oracle | fixed at construction |
| Consumer callback | runs inside `fulfill()` | separate `deliver()` after the result is final |
| Code upgrade | none | **none**: the code is immutable; a fix is a new deployment |

The reasoning: BLS signatures are unique. Once the oracle's BLS key and the
drand key are fixed before the drand round is public, there is exactly one
valid `gamma` (and so one `beta`) per request. The operator can still refuse to
answer; it cannot pick an answer.

### What is and is not guaranteed

- **No one can choose or change a result**: not the operator, not the admin,
  not a requester. The only outside trust is drand's threshold (no group of
  drand nodes at or above its threshold colluding).
- **The operator can withhold.** It learns the output a few seconds before it
  publishes it (once the drand round is out) and can decline to fulfill. The
  request is then refunded. This gives it no choice of output unless a consumer
  re-requests for the same event (see the rules below). The admin can withhold
  too, by revoking the request's key epoch before it is fulfilled; that is
  public, stops the whole service until a rotation executes, and likewise only
  leads to a refund.
- **No one knows the output when the request is made**: it depends on a drand
  round that is published 9–12 s later.

How this compares with other VRF services:

| | Can the operator choose? | Does the operator know the output first? | Can one party withhold? | Code replaceable? |
|---|---|---|---|---|
| Stellar-VRF V2 | no | yes, seconds before publishing | yes (refund) | no |
| [Chainlink VRF](https://docs.chain.link/vrf/v2-5/security) | no | yes | yes | no in place; new coordinator per version ([migration](https://docs.chain.link/vrf/v2-5/migration-from-v2)) |
| [Pyth Entropy](https://docs.pyth.network/entropy/protocol-design) | no | yes, before revealing | yes | — |
| [Supra dVRF](https://docs.supra.com/dvrf/learn-supra-dvrf/supra-dvrf-architecture-guide) | no | no single node (threshold BLS) | no single node | — |

Removing withholding by a single party needs several independent operators
holding shares of one threshold BLS key. A threshold BLS signature is an
ordinary BLS signature, so this contract would verify it unchanged (the epoch
key becomes the group key); the work is operational (DKG, independent
operators).

## Roles

- **Admin**: cold key or multisig Stellar account. Proposes/executes key
  rotations, revokes epochs, changes the per-request fee (see below) and
  proposes/executes admin transfers. Must
  differ from the operator (enforced). The admin **cannot change any result**:
  a rotation applies only to requests made after it executes, and revoking an
  epoch only makes its pending requests refundable (it can stop the service,
  not steer it). The admin cannot replace the code: there is no upgrade entry
  point, and CI fails if the WASM imports `update_current_contract_wasm`.
- **Operator**: hot key on the worker hosts. Can only `fulfill()` requests of
  its own epoch and receives the per-request fee.
- **drand quicknet**: the randomness beacon. Its group key does not change on
  reshares; a new key is a new chain, which needs a new deployment.

## Request lifecycle

1. `request()` / `request_with_callback()` — fee escrowed, request bound to
   the active epoch and to drand round `current + round_offset` (offset ≥ 4,
   so the beacon appears 9–12 s after the ledger closes).
2. `fulfill(id, proof)` — operator of the request's epoch; verifies the drand
   signature (fixed key), alpha (`domain tag ‖ contract ‖ request_id ‖ context ‖
   round ‖ sha256(sig) ‖ epoch_id`, hashed), the BLS-VRF pairing against the epoch key, and beta. Pays the fee
   to that epoch's operator. Runs no consumer code; its cost is fixed
   (58.28M CPU instructions simulated on Testnet, with or without a callback).
3. `deliver(id)` — anyone; calls `on_vrf(id, beta, alpha)` on the requester.
   If `on_vrf` fails, only the delivery reverts and can be retried. The result
   is always readable with `get_beta()`.
4. `fulfill()` is accepted only until 100 rounds (5 min) past the bound round.
   After that the request can only be refunded: `timeout_refund(id)` by the
   requester, or by anyone after 28 800 rounds (24 h); `emergency_refund(id)` by
   anyone once the request's epoch is revoked. The fee always goes back to the
   requester.

## Timelocks

Key rotation waits at least 4 hours, fee changes and admin transfer at least
12 hours. They are measured in seconds of ledger close time, not in ledgers,
so they keep their length if the network closes ledgers faster. `pending_*`
getters return `execute_after`, the Unix time from which a proposal can be
executed.

## Fee

A request escrows the current fee in the fee token (native XLM). `fulfill()`
pays it to the operator of the request's epoch; a refund returns it to the
requester. Each request records the amount it escrowed, so a later fee change
never alters what an open request pays out or gets back.

The admin can change the fee with `propose_fee_change` → (admin timelock, 12 h
minimum) → `execute_fee_change`. It applies only to requests made after it
executes and can never exceed `max_fee()`, which is fixed at construction.
`fee()` returns the current fee, `pending_fee_change()` a change that is on its
way. A requester's authorization covers an exact amount, so a fee change
between simulating and submitting a request makes that transaction fail, never
pay more.

## Errors

Every refusal is a numbered contract error, visible on-chain as
`Error(Contract, #N)`: for example `RequestNotFound` 1030, `AlreadyFulfilled`
1031, `AlreadyRefunded` 1032, `NotFulfilled` 1033, `FulfillmentWindowClosed`
1042, `TimeoutNotReached` 1060. The full list is the `Error` enum in
`soroban-contract/src/lib.rs`; both SDKs name and explain them
(`VrfContractError` in JS, `VrfError::Contract` in Rust). The numbers start at
1001 so they cannot be mistaken for the fee token's errors (1–13), which a
caller sees when a fee transfer fails, and they will never change: the contract
is immutable.

## Rules for consumers

- **Freeze everything the outcome depends on before calling `request()`.** The
  output becomes public at `fulfill()`, and `on_vrf` runs later, in
  `deliver()`. A consumer that still accepts bets, entries or withdrawals in
  between can be exploited by anyone who reads the output.
- `on_vrf` cannot call back into the VRF contract (Soroban prohibits
  re-entry). Derive values locally and request the next draw in a separate
  transaction.

- **Never request new randomness for the same event after a refund.** Whoever
  withheld the first result would get a re-roll. Cancel or void the event.
- Store `beta` in your own contract from `on_vrf` (or read `get_beta`). Stored
  results can expire with their TTL; the `fulfill` event in the ledger history
  is the permanent record.
- `on_vrf` must check `vrf_contract.require_auth()` and be idempotent.
- A consumer **contract** that pays the fee from its own balance must
  pre-authorize the fee transfer before calling `request_with_callback`:
  `env.authorize_as_current_contract(...)` for `transfer(self, vrf, fee)` on the
  fee token (read both with the VRF contract's `fee()`). The VRF contract makes
  that call, not the consumer, so without it every request fails.
  `consumer-example` shows the exact code.
- Domains passed to `derive_range_for_domain` must be fixed before `request()`.
- Read `fee()` when you request; do not hard-code the amount.
- The contract is immutable, so a new version is a new address. Let your admin
  change the VRF address your contract uses, but never while one of your draws
  is pending (`set_vrf_contract` in `consumer-example` refuses that).

## Key rotation runbook

1. Generate the new operator account and BLS key.
2. `NETWORK=… node oracle-worker/v2_rotate.mjs propose` (admin signs; the new
   operator signs its own authorization; the script computes the proof of
   possession).
3. Restart the worker with the **new** keys as `ORACLE_STELLAR_SECRET` /
   `ORACLE_BLS_SECRET_KEY` and the **old** keys as
   `ORACLE_PREVIOUS_STELLAR_SECRET` / `ORACLE_PREVIOUS_BLS_SECRET_KEY`. The
   startup check accepts either set matching the active epoch.
4. After the timelock: `v2_rotate.mjs execute`. New requests use the new epoch;
   requests made before keep using the old keys.
5. 24 h later (every old request is fulfilled or refundable by anyone), remove
   the `ORACLE_PREVIOUS_*` variables.

If an operator key is compromised: `v2_rotate.mjs revoke <epoch>` immediately
(no timelock). Its unfulfilled requests can be `emergency_refund`ed at once.
Revoking the active epoch stops new requests until a new rotation executes.

## Storage and TTL

Epoch records are never deleted (a deletion refunds no rent on Soroban, and a
pending request must always find its keys). The active epoch entry is extended
on every request and fulfillment, and `ttl_extend.mjs` keeps it alive together
with the instance and code entries when there is no traffic.

## Security reviews

Both are internal and AI-assisted, not independent audits:
[`SECURITY_REVIEW_V2.md`](SECURITY_REVIEW_V2.md) (before launch) and
[`SECURITY_REVIEW_2026-12.md`](SECURITY_REVIEW_2026-12.md) (after launch, with the
results of the automated scanners).

## Evidence

- `soroban-contract/src/test.rs`: 88 tests. Every success path uses a real
  drand quicknet beacon (round 32 427 720) and proofs generated with
  `@noble/curves`, recomputed on the Soroban host
  (`test_noble_vector_matches_host_computation`). Rotation keeps old requests
  on their epoch (`test_rotation_keeps_pending_requests_on_their_epoch`,
  `test_new_key_cannot_fulfill_old_epoch_request`); abandoned requests cannot
  block rotation (`test_many_rotations_with_abandoned_requests`); a failing
  callback cannot undo a result (`test_failing_callback_cannot_undo_result_and_stays_retryable`).
- `oracle-worker/src/vrf.test.ts`: the worker produces byte-identical proofs
  for the same fixtures.
- `test_pop_from_operator_tool_accepted`: the PoP produced by `v2_lib.mjs` is
  accepted by the contract.

## Testnet runs

Every build was deployed and exercised on Testnet with a 2-of-3 multisig admin.
The transactions are listed in [`SECURITY_REVIEW_V2.md`](SECURITY_REVIEW_V2.md).
