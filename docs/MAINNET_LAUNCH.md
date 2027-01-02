# Stellar-VRF V2 — Mainnet launch checklist

> **Status: done.** V2 has been live on Mainnet since 2026-12-06, at
> `CBJT2EP7R2TQKK7BUD7TGINBK75VJEMFPFJBQBS2KSGWS4RZMQKDQNNU`. The values it was
> deployed with are in
> [`deployed.v2.mainnet.json`](../oracle-worker/deployed.v2.mainnet.json):
> request fee 0.3 XLM, maximum fee 10 XLM, rotation timelock 4 h, admin
> timelock 12 h, a 2-of-3 multisig admin. The Mainnet workers use no channel
> accounts, so they fulfill about one request per ledger.

This is the procedure for that launch, kept for a future deployment (a new
contract version, or an independent operator's own instance). Every step was
first run on Testnet with the same tools (see `SECURITY_REVIEW_V2.md`). Do the
steps in order; do not skip a "verify" line.

Throughout: `cd oracle-worker`, Node ≥ 22.12, and `export NETWORK=mainnet`.

## 0. Before you start

- [ ] CI is green on the commit you deploy.
- [ ] You have read `V2_SECURITY_MODEL.md` (trust model, rules for consumers)
      and `SECURITY_REVIEW_V2.md` (internal review, not an independent audit).
- [ ] CI's "Release WASM build" step printed `OK: immutable` for that build.
- [ ] The WASM you deploy is the CI build of that commit. Either download the
      artifact `soroban_vrf_oracle-wasm` of that CI run, or build it yourself
      with `scripts/build_release_wasm.sh` (a plain `cargo build` embeds your
      machine's paths and gives another hash). Its SHA-256 must equal the hash
      printed by the CI job "Release WASM build"; pass that hash to the deploy
      tool as `WASM_SHA256`, which refuses any other file on Mainnet.

## 1. Keys (new ones; never reuse Testnet or V1 keys)

| Key | Where it lives | Used for |
|---|---|---|
| Admin account (G…) | nowhere after step 2: its master key is disabled | the on-chain admin address |
| 3 admin signer keys | 3 separate devices, hardware wallets if possible, held by people who can be reached | governance (2 of 3) |
| Operator account + BLS key | the worker hosts' secret store | `fulfill()` only |
| Keeper account | the cron host | TTL extension only |
| Channel accounts (optional) | the worker hosts' secret store | pay network fees for `fulfill()`; cannot fulfill on their own |

- [ ] Generate the operator's Stellar key (any Stellar wallet or
      `stellar keys generate`) and its BLS key (`npm run keygen`) on the
      worker host. The BLS key must be new for this deployment.
- [ ] Generate the 3 signer keys on their devices. Only their public keys
      leave the devices.
- [ ] Create and fund the admin account (a few XLM for fees) and the operator
      account (enough for fees; the fee guard's floor is 5 XLM).

## 2. Admin multisig

```bash
ADMIN_SECRET=S…(admin master) SIGNERS=G…,G…,G… THRESHOLD=2 node v2_admin_multisig.mjs
```

- [ ] Verify: `ADMIN_PUBLIC=G… node v2_admin_multisig.mjs --check` prints
      `OK: 2-of-3 multisig, master key disabled.`
- [ ] Destroy the admin master secret.

A single key can no longer act as admin. If two signers are lost, governance
is lost for good (the contract keeps working; its keys can no longer be
rotated or revoked), so keep the three keys in three places.

## 3. Deploy

The deploy transaction needs the admin (2 signatures) and the operator's
authorization. Without `ADMIN_SECRETS` the script prints the transaction XDR
to sign with the signer devices (for example in Stellar Lab) and submit. The
operator's authorization inside it is valid for 100 ledgers (about 8
minutes), so have the signers ready before you run it:

```bash
NETWORK=mainnet WASM_SHA256=<hash printed by CI> \
  ADMIN_PUBLIC=G… ORACLE_STELLAR_SECRET=S… ORACLE_BLS_SECRET_KEY=… node v2_deploy.mjs
```

Set the fee yourself with `FEE_STROOPS` and `MAX_FEE_STROOPS`. The live
Mainnet contract was deployed with 3000000 (0.3 XLM) and 100000000 (10 XLM).
If you leave them unset, the script uses its own lower defaults: fee 0.2 XLM in
native XLM, **maximum fee 2 XLM** (the admin can later change the fee but never above this,
and the maximum itself can never be changed: choose it now), round offset 4, rotation timelock 4 h
(14 400 s), admin timelock 12 h (43 200 s; fee changes and admin transfer). The timelocks
are measured in seconds of ledger close time, so they do not depend on how
fast the network closes ledgers. To choose longer ones, set
`ROTATION_TIMELOCK_SECS` / `ADMIN_TIMELOCK_SECS` (maximum 30 days). They
cannot be changed later.

- [ ] Verify on-chain (read-only): `CONTRACT_ADDRESS=C… node v2_monitor.mjs`
      shows the expected admin and operator and `all clear` (TTL alerts are
      handled in step 5).
- [ ] Record the contract address and the WASM hash publicly.

## 4. Worker

- [ ] `.env`: `CONTRACT_ADDRESS`, `ORACLE_STELLAR_SECRET`,
      `ORACLE_BLS_SECRET_KEY`, Mainnet RPC and passphrase, `REDIS_URL`
      for HA (TLS, and not on a worker's own host: see `HA_DEPLOYMENT.md`). Leave `ORACLE_PREVIOUS_*` unset.
- [ ] Start it. Verify the log line `Chain config check: … a key set serves
      the active epoch.` If it refuses to start, fix the configuration; do not
      set `SKIP_CHAIN_CONFIG_CHECK` (refused on Mainnet anyway).
- [ ] Make one real request with the JS SDK and wait for the fulfillment.
      Verify `derive_random_in_range` on-chain equals the SDK's offline value.

### Throughput: channel accounts

One Stellar account gets one transaction per ledger (~5 s), so with the
operator account alone the worker fulfills about one request per ledger, and a
burst of more than ~60 requests cannot all be served inside the 5-minute
window (the rest are refunded). To serve more, create a few extra accounts,
fund each with some XLM, and list their secrets in `CHANNEL_SECRETS`: N
channels + the operator = N + 1 fulfillments per ledger (15 simultaneous
requests were all fulfilled in 20–32 s on Testnet with 4 channels). A channel
only pays the network fee; each call still needs the operator's signed
authorization, so a stolen channel key can spend that channel's XLM and
nothing else. Request fees are paid to the operator account: top the channels
up from it. This is a worker setting; it can be added or changed at any time
without touching the contract.

- [ ] If you use channels: `CHANNEL_SECRETS` set on every worker host, and
      `MONITOR_CHANNELS=G…,G…` (public keys) set for the monitor.

## 5. Monitoring and upkeep (required, not optional)

The timelocks protect users only if someone notices a proposal.

- [ ] Cron, every 5 minutes, on a host with **no keys**:
      `NETWORK=mainnet CONTRACT_ADDRESS=C… node v2_monitor.mjs`
      and alert on a non-zero exit. It reports pending rotations, fee
      changes and admin transfers, a revoked active epoch, an admin account that is not a
      multisig, a low operator or channel balance and entries close to expiry.
- [ ] Cron, weekly, with the keeper key only: `node ttl_extend.mjs --mainnet`.
      A contract with no traffic expires otherwise.
- [ ] Alert on the worker's `/health` endpoint and on its process being down.

When you intend a governance action yourself, run the monitor with
`MONITOR_EXPECT=rotation` (or `admin`) so the expected proposal is
reported as information instead of an alert (`fee` for a fee change).

## 6. Publish the pages and the SDK

- [ ] Put the contract address into the pages and READMEs, commit, push:
      `scripts/set_contract.sh mainnet C…`
- [ ] Run the "Deploy to GitHub Pages" workflow (Actions tab → Run workflow).
      It refuses to publish without a Mainnet address. Until you run it, the
      published site stays as it was.
- [ ] Publish `stellar-vrf-sdk` to npm and crates.io (see `SDK_RELEASE.md`).
      For this launch that was 3.0.0, since replaced by 3.0.1. 2.x stays the SDK
      for the V1 contract.

## 7. Moving users off V1

- [ ] Announce the V2 address and that V1 will stop being served on a date.
- [ ] The V1 worker runs from the `v1` branch (`git checkout v1`), never from
      `main`. Keep it running until V1 has no pending requests, then stop
      it. V1 requests that are never fulfilled remain refundable by their
      requesters.
- [ ] Do not register the V1 keys on V2.

## Incident quick reference

| Situation | Action |
|---|---|
| Operator key suspected stolen | `v2_rotate.mjs revoke <active epoch>` (2 signers, immediate). Pending requests become refundable at once; new requests stop until a rotation executes (4 h). Then `propose` with new keys. A rotation that was already pending stays pending and can be executed when its own timelock ends; cancel it first if its keys are suspect too. A stolen operator key cannot choose outputs, only withhold. |
| Unexpected `pending KEY ROTATION / FEE CHANGE / ADMIN TRANSFER` alert | Two admin signer keys were used without your knowledge. If you still control two signers, cancel it (`v2_rotate.mjs cancel`, `cancel-fee` or `cancel-admin-transfer`) and replace the signers. If you do not, you cannot stop it: tell users immediately; the timelock (4 h for a rotation, 12 h for an admin transfer) is their time to stop using the contract. Neither can change a result or the code. |
| Worker down | Requests expire after 5 minutes and are refundable. Restart; it recovers open requests from recent events. |
| Planned key rotation | Runbook in `V2_SECURITY_MODEL.md`. |
| Changing the fee | `v2_rotate.mjs propose-fee <stroops>` (2 signers), wait the admin timelock (12 h), `execute-fee`. Run the monitor with `MONITOR_EXPECT=fee` meanwhile. Only later requests pay the new fee. |
| A call is refused | The error is `Error(Contract, #N)`: look N up in the `Error` enum (`soroban-contract/src/lib.rs`) or let the JS SDK name it. |
