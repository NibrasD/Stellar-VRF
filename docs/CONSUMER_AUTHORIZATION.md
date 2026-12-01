# Consumer contracts: callbacks and authorization

How a Soroban contract requests randomness, receives it, and what it must
check. The complete, tested example is [`consumer-example/`](../consumer-example).

## The flow

```
Consumer ──request_with_callback(ctx, self, self, "on_vrf")──▶ VRF contract     fee escrowed
Operator ──fulfill(id, proof)──────────────────────────────▶ VRF contract     result final, public
Anyone ────deliver(id)─────────────────────────────────────▶ VRF contract ──on_vrf(id, beta, alpha)──▶ Consumer
```

- `fulfill()` runs **no** consumer code. The result is final and readable
  (`get_beta`) as soon as it succeeds.
- `on_vrf` is called by a separate `deliver(id)` transaction. The oracle worker
  sends it; anyone may send or retry it, your own contract or backend included.
- If `on_vrf` fails (a panic, an error, too little CPU or memory in that
  transaction), only the delivery reverts. The result is unaffected and
  `deliver(id)` can be sent again.

## What the VRF contract enforces

- `callback_contract` must equal `requester`, and the requester must authorize
  the request. Nobody can make the VRF contract call a contract that did not
  ask.
- The callback function is always `on_vrf`.

## What your contract must do

**1. Authenticate the caller.** `on_vrf` is called by the VRF contract, not by
the user and not by the oracle. Store the VRF contract's address and require
its authorization:

```rust
pub fn on_vrf(env: Env, request_id: u64, beta: BytesN<32>, _alpha: BytesN<32>) {
    let vrf: Address = env.storage().instance().get(&Key::VrfContract).unwrap();
    vrf.require_auth();            // only the VRF contract can pass this
    // ...
}
```

Without this check anyone can call `on_vrf` with a `beta` of their choice.

**2. Accept only requests you made, once.** Keep a record of your pending
request ids, reject an unknown id, and reject a second delivery for the same
id.

**3. Pre-authorize the fee.** The VRF contract takes its fee by calling
`transfer(consumer, vrf, fee)` on the fee token. That call is made by the VRF
contract, so a consumer contract paying from its own balance must authorize
exactly that sub-invocation before it requests, or every request fails:

```rust
let (fee_token, fee): (Address, i128) =
    env.invoke_contract(&vrf, &Symbol::new(&env, "fee"), vec![&env]);
if fee > 0 {
    env.authorize_as_current_contract(vec![&env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: fee_token,
                fn_name: Symbol::new(&env, "transfer"),
                args: vec![&env, me.clone().into_val(&env), vrf.clone().into_val(&env), fee.into_val(&env)],
            },
            sub_invocations: vec![&env],
        }),
    ]);
}
```

Read `fee()` at request time: the admin can change the fee (within a maximum
fixed at deployment, after a timelock).

**4. Freeze the outcome's inputs before you request.** The result is public
from `fulfill()` on, and `on_vrf` runs later. If your contract still accepts
bets, entries or withdrawals in between, anyone who reads the result can
exploit it. Close the round first, then request.

**5. Do not call the VRF contract from `on_vrf`.** Soroban forbids re-entry, so
a call back into the VRF contract (for example `derive_random_in_range`, or a
new request) fails the delivery. Derive values locally from `beta`
(`derive_in_range` in the example is byte-for-byte the contract's function) and
make any new request in a separate transaction.

**6. Handle "no answer".** A request can be fulfilled only within 5 minutes
(100 drand rounds) of its bound round. After that it can only be refunded:
`timeout_refund(id)` by the requester (your contract, so expose an entry point
for it), or by anyone after 24 hours; `emergency_refund(id)` by anyone if the
request's key epoch was revoked. The fee comes back to your contract.
**Cancel the draw. Never request again for the same event**: whoever withheld
the first result would get a second roll.

**7. Keep the VRF address changeable, but not mid-draw.** The VRF contract is
immutable, so a new version is a new address. Let your admin switch it, and
refuse the switch while any of your requests is pending (the example's
`set_vrf_contract`). Request ids are only unique within one VRF contract: key
stored results by the VRF address as well as the id.

## Errors

A refused call returns `Error(Contract, #N)`. The numbers above 1000 are the
VRF contract's (the `Error` enum in `soroban-contract/src/lib.rs`); small
numbers come from the fee token, usually an insufficient balance for the fee.
