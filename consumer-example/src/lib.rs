//! # VRF Consumer Example Contract
//!
//! Demonstrates consuming verifiable randomness from the Soroban VRF Oracle.
//! This example implements a **scientific random sampling** use-case:
//! a contract that requests cryptographically verifiable random samples
//! for use in statistical simulations, Monte Carlo methods, or fair selection.
//!
//! ## Usage pattern
//!
//! ```text
//! 1. Consumer calls: request_sample(requester, range_max) → sample_id
//! 2. Internally:     VRF.request_with_callback(ctx, self_address, Symbol::new("on_vrf"))
//! 3. Oracle fulfills: VRF.fulfill(sample_id, proof)       (result is now final)
//! 4. Anyone delivers: VRF.deliver(sample_id)
//!    → VRF calls:     Consumer.on_vrf(sample_id, beta_output, alpha_seed)
//! 5. Consumer stores: random_value ∈ [0, range_max)
//! ```
//!
//! `fulfill()` never runs consumer code, so nothing `on_vrf` does can undo or
//! block the result. If `on_vrf` fails, `deliver()` reverts and can be retried;
//! the result is always readable with the VRF contract's `get_beta()`.
//!
//! ## Authorization model
//!
//! The VRF contract is the **caller** of `on_vrf`, NOT the original requester.
//! Consumer contracts MUST call `vrf_contract.require_auth()` inside the callback.
//!
//! ## Security notes
//!
//! - Validate `sample_id` belongs to a pending request your contract initiated.
//! - Implement idempotency: reject duplicate on_vrf calls for the same sample_id.
//! - The `beta_output` is deterministic given the same `alpha_seed` and oracle key.
//! - Never request new randomness for the same event after a refund. Whoever
//!   withheld the first result would otherwise get a re-roll. Cancel the event
//!   instead (this example drops the pending sample in `refund_sample`).

#![no_std]
#![allow(unknown_lints)]
#![allow(deprecated)]

use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN, Env, IntoVal,
    Symbol,
};

const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
const INSTANCE_TTL_EXTEND: u32 = 518_400;
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
const PERSISTENT_TTL_EXTEND: u32 = 518_400;

/// Storage keys for the consumer contract.
#[contracttype]
#[derive(Clone)]
pub enum ConsumerKey {
    /// Contract administrator
    Admin,
    /// The trusted VRF oracle contract address (set at initialization).
    VrfContract,
    /// Pending sample requests: sample_id → range_max. All of them belong to
    /// the current `VrfContract` (see `set_vrf_contract`).
    PendingSample(u64),
    /// Fulfilled random samples: (VRF contract, sample_id) → random_value ∈
    /// [0, range_max). Keyed by the VRF contract as well, because request ids
    /// are only unique within one VRF contract.
    SampleResult(Address, u64),
    /// Number of samples requested and neither delivered nor refunded.
    PendingCount,
}

/// VRF Random Sampling Consumer Contract
///
/// Requests verifiable random samples for scientific/statistical applications.
/// Each sample is cryptographically verifiable and bias-resistant.
#[contract]
pub struct VrfSamplingContract;

#[contractimpl]
impl VrfSamplingContract {
    /// Constructor called atomically by the Soroban host at deploy time.
    ///
    /// Because this is a `__constructor`, it runs in the same transaction as
    /// `uploadContractWasm` / `createContractV2`.  No one else can race to call
    /// it: the host guarantees it executes exactly once, with the deployer as the
    /// transaction signer.  `admin` must be the same account that signs the
    /// deploy transaction (`admin.require_auth()` enforces this).
    pub fn __constructor(env: Env, admin: Address, vrf_contract: Address) {
        admin.require_auth();
        env.storage().instance().set(&ConsumerKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&ConsumerKey::VrfContract, &vrf_contract);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);

        env.events()
            .publish((symbol_short!("init"),), (admin, vrf_contract));
    }

    /// Request a verifiable random sample in the range [0, range_max).
    ///
    /// # Authorization
    /// Restricted to the contract `admin` to prevent unauthorized callers from
    /// triggering paid requests funded by this contract's balance.
    pub fn request_sample(env: Env, caller: Address, range_max: u64) -> u64 {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        if caller != admin {
            panic!("not authorized");
        }
        if range_max == 0 {
            panic!("range_max must be greater than zero");
        }

        let vrf_contract: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));

        // Build a unique context for this sample request.
        let mut context = Bytes::new(&env);
        context.append(&Bytes::from_slice(&env, &range_max.to_be_bytes()));
        context.append(&Bytes::from_slice(
            &env,
            &env.ledger().sequence().to_be_bytes(),
        ));

        let self_addr = env.current_contract_address();

        // The VRF contract escrows its fee by calling `transfer(self, vrf, fee)`
        // on the fee token. That call is made by the VRF contract, not by us,
        // so this contract must pre-authorize exactly that sub-invocation.
        // Without it every request fails once the fee is non-zero.
        let (fee_token, fee_amount): (Address, i128) = env.invoke_contract(
            &vrf_contract,
            &Symbol::new(&env, "fee"),
            soroban_sdk::vec![&env],
        );
        if fee_amount > 0 {
            env.authorize_as_current_contract(soroban_sdk::vec![
                &env,
                InvokerContractAuthEntry::Contract(SubContractInvocation {
                    context: ContractContext {
                        contract: fee_token,
                        fn_name: Symbol::new(&env, "transfer"),
                        args: soroban_sdk::vec![
                            &env,
                            self_addr.clone().into_val(&env),
                            vrf_contract.clone().into_val(&env),
                            fee_amount.into_val(&env),
                        ],
                    },
                    sub_invocations: soroban_sdk::vec![&env],
                }),
            ]);
        }

        let sample_id: u64 = env.invoke_contract(
            &vrf_contract,
            &Symbol::new(&env, "request_with_callback"),
            soroban_sdk::vec![
                &env,
                context.into_val(&env),
                self_addr.clone().into_val(&env),
                self_addr.into_val(&env),
                Symbol::new(&env, "on_vrf").into_val(&env),
            ],
        );

        // Track the pending request with its range.
        env.storage()
            .persistent()
            .set(&ConsumerKey::PendingSample(sample_id), &range_max);
        env.storage().persistent().extend_ttl(
            &ConsumerKey::PendingSample(sample_id),
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND,
        );
        add_pending(&env, 1);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);

        env.events()
            .publish((symbol_short!("req_smpl"),), (sample_id, caller, range_max));

        sample_id
    }

    /// VRF callback — invoked by the VRF oracle contract after fulfillment.
    ///
    /// # Authorization model
    /// Only the trusted VRF contract may call this function.
    /// We verify by calling `vrf_contract.require_auth()`.
    ///
    /// # Arguments
    /// - `sample_id`: the VRF request this callback corresponds to
    /// - `beta_output`: the 32-byte verifiable random output
    /// - `alpha_seed`: the deterministic input seed
    pub fn on_vrf(env: Env, sample_id: u64, beta_output: BytesN<32>, _alpha_seed: BytesN<32>) {
        // Authorization: only the trusted VRF contract can invoke this callback.
        let vrf_contract: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));
        vrf_contract.require_auth();

        // Idempotency: reject if already processed.
        if env
            .storage()
            .persistent()
            .has(&ConsumerKey::SampleResult(vrf_contract.clone(), sample_id))
        {
            panic!("already processed");
        }

        // Validate this is a request we initiated.
        let range_max: u64 = env
            .storage()
            .persistent()
            .get(&ConsumerKey::PendingSample(sample_id))
            .unwrap_or_else(|| panic!("unknown sample_id"));

        // Derive an exactly uniform value in [0, range_max). This is the VRF
        // contract's own `derive_random_in_range(sample_id, range_max)`,
        // computed locally from the beta we were just handed, so anyone can
        // re-check a stored sample against the oracle with one read-only call.
        let sample = derive_in_range(&env, sample_id, &beta_output, range_max);

        // Store the result.
        let result_key = ConsumerKey::SampleResult(vrf_contract, sample_id);
        env.storage().persistent().set(&result_key, &sample);
        env.storage().persistent().extend_ttl(
            &result_key,
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND,
        );

        // Clean up pending marker.
        env.storage()
            .persistent()
            .remove(&ConsumerKey::PendingSample(sample_id));
        add_pending(&env, -1);

        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);

        // Emit event with the sample result.
        env.events()
            .publish((symbol_short!("sample"),), (sample_id, sample, range_max));
    }

    /// Query the random sample result for a fulfilled request.
    ///
    /// Returns the random value ∈ [0, range_max) for the given `sample_id`.
    /// Does not extend TTL on read to prevent unprivileged callers from pinning state.
    pub fn get_sample(env: Env, sample_id: u64) -> u64 {
        let vrf_contract: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));
        Self::get_sample_of(env, vrf_contract, sample_id)
    }

    /// Like `get_sample`, for a sample that was requested from an earlier VRF
    /// contract (before `set_vrf_contract`).
    pub fn get_sample_of(env: Env, vrf_contract: Address, sample_id: u64) -> u64 {
        env.storage()
            .persistent()
            .get(&ConsumerKey::SampleResult(vrf_contract, sample_id))
            .unwrap_or_else(|| panic!("sample not available"))
    }

    /// Point this contract at another VRF contract (for example a newer
    /// version: the VRF contract itself is immutable, so a new version is a new
    /// address). Admin-only.
    ///
    /// Refused while any sample is pending. A pending sample must be answered
    /// by the VRF contract it was requested from, and `on_vrf` trusts exactly
    /// one VRF contract, so switching mid-flight would either strand those
    /// samples or let the admin swap the randomness source of an open draw.
    /// Wait for delivery, or refund them first.
    pub fn set_vrf_contract(env: Env, caller: Address, new_vrf_contract: Address) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        if caller != admin {
            panic!("not authorized");
        }
        if pending_count(&env) != 0 {
            panic!("samples pending");
        }
        env.storage()
            .instance()
            .set(&ConsumerKey::VrfContract, &new_vrf_contract);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
        env.events()
            .publish((symbol_short!("set_vrf"),), new_vrf_contract);
    }

    /// Samples requested and neither delivered nor refunded.
    pub fn pending_samples(env: Env) -> u32 {
        pending_count(&env)
    }

    /// Delete a fulfilled sample result to reclaim contract storage rent.
    /// Restricted to the admin.
    pub fn cleanup_sample(env: Env, caller: Address, sample_id: u64) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        if caller != admin {
            panic!("not authorized");
        }

        let vrf_contract: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));
        let key = ConsumerKey::SampleResult(vrf_contract, sample_id);
        if env.storage().persistent().has(&key) {
            env.storage().persistent().remove(&key);
            env.events().publish((symbol_short!("cleanup"),), sample_id);
        }
    }

    /// Reclaim the escrowed fee of a sample the oracle never fulfilled.
    ///
    /// Before the expiry window the VRF contract's `timeout_refund()` requires
    /// the *requester's* authorization, and the requester of a callback
    /// request is this contract, hence this entrypoint. (After expiry anyone
    /// can trigger the refund; the fee still comes back here.) Admin-only.
    /// It works at once if the request's key epoch was revoked
    /// (`emergency_refund()`), and otherwise fails until the timeout window
    /// has passed.
    pub fn refund_sample(env: Env, caller: Address, sample_id: u64) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        if caller != admin {
            panic!("not authorized");
        }
        let vrf_contract: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));
        // Anyone can refund an expired request (or one of a revoked key epoch)
        // directly on the VRF contract; the fee still comes back here. In that
        // case there is nothing left to claim, only the pending marker to drop.
        let already_refunded: bool = env.invoke_contract(
            &vrf_contract,
            &Symbol::new(&env, "is_refunded"),
            soroban_sdk::vec![&env, sample_id.into_val(&env)],
        );
        if !already_refunded {
            // A request of a revoked key epoch can be refunded at once with
            // `emergency_refund()`; it fails (and changes nothing) for any
            // other request, which then waits for `timeout_refund()`.
            let emergency = env.try_invoke_contract::<(), soroban_sdk::Error>(
                &vrf_contract,
                &Symbol::new(&env, "emergency_refund"),
                soroban_sdk::vec![&env, sample_id.into_val(&env)],
            );
            if !matches!(emergency, Ok(Ok(()))) {
                env.invoke_contract::<()>(
                    &vrf_contract,
                    &Symbol::new(&env, "timeout_refund"),
                    soroban_sdk::vec![&env, sample_id.into_val(&env)],
                );
            }
        }
        if env
            .storage()
            .persistent()
            .has(&ConsumerKey::PendingSample(sample_id))
        {
            env.storage()
                .persistent()
                .remove(&ConsumerKey::PendingSample(sample_id));
            add_pending(&env, -1);
            env.events()
                .publish((symbol_short!("refunded"),), sample_id);
        }
    }

    /// Query the admin address.
    pub fn admin(env: Env) -> Address {
        let admin_addr: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
        admin_addr
    }

    /// Query the VRF contract address.
    pub fn vrf_contract(env: Env) -> Address {
        let vrf: Address = env
            .storage()
            .instance()
            .get(&ConsumerKey::VrfContract)
            .unwrap_or_else(|| panic!("not initialized"));
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
        vrf
    }
}

/// Byte-for-byte copy of the VRF contract's `derive_random_in_range()`:
///
/// `h = sha256("VREP_DERIVE_V2" ‖ 0x02 ‖ request_id_be ‖ max_be ‖ beta)`, split
/// into two 128-bit big-endian candidates. A candidate `c` is accepted iff
/// `c < 2^128 - (2^128 mod max)`, the largest multiple of `max` that fits, so
/// `c mod max` is **exactly** uniform (no modulo bias).
///
/// Constant cost: one sha256, no loop. That matters inside a callback, where an
/// unbounded loop could exhaust the budget. If both candidates are rejected
/// (probability < 2^-128) this panics, as the oracle contract does; there is
/// no biased fallback.
fn derive_in_range(env: &Env, request_id: u64, beta: &BytesN<32>, max: u64) -> u64 {
    if max == 1 {
        return 0;
    }
    let mut input = Bytes::from_slice(env, b"VREP_DERIVE_V2");
    input.push_back(0x02);
    input.append(&Bytes::from_slice(env, &request_id.to_be_bytes()));
    input.append(&Bytes::from_slice(env, &max.to_be_bytes()));
    input.append(&Bytes::from_slice(env, &beta.to_array()));
    let h = env.crypto().sha256(&input).to_array();

    let m = max as u128;
    let rem = 0u128.wrapping_sub(m) % m; // 2^128 mod max
    for half in [&h[0..16], &h[16..32]] {
        let mut buf = [0u8; 16];
        buf.copy_from_slice(half);
        let c = u128::from_be_bytes(buf);
        // rem < m <= 2^64, so this cannot wrap.
        if c <= u128::MAX.wrapping_sub(rem) {
            return (c % m) as u64;
        }
    }
    panic!("range derivation failed: both candidates rejected");
}

fn pending_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&ConsumerKey::PendingCount)
        .unwrap_or(0)
}

fn add_pending(env: &Env, delta: i32) {
    let next = pending_count(env).saturating_add_signed(delta);
    env.storage()
        .instance()
        .set(&ConsumerKey::PendingCount, &next);
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    /// Just enough of the VRF contract's interface for the consumer's own
    /// bookkeeping. Ids restart at 1 on every instance, like the real
    /// contract's ids, which are only unique within one deployment.
    #[contract]
    struct MockVrf;

    #[contractimpl]
    impl MockVrf {
        pub fn fee(env: Env) -> (Address, i128) {
            (env.current_contract_address(), 0)
        }
        pub fn request_with_callback(
            env: Env,
            _context: Bytes,
            _requester: Address,
            _callback_contract: Address,
            _callback_fn: Symbol,
        ) -> u64 {
            let n: u64 = env.storage().instance().get(&0u32).unwrap_or(0) + 1;
            env.storage().instance().set(&0u32, &n);
            n
        }
        pub fn is_refunded(env: Env, id: u64) -> bool {
            env.storage().persistent().get(&id).unwrap_or(false)
        }
        pub fn timeout_refund(env: Env, id: u64) {
            if env.storage().instance().has(&symbol_short!("early")) {
                panic!("TimeoutNotReached");
            }
            env.storage().persistent().set(&id, &true);
        }
        pub fn emergency_refund(env: Env, id: u64) {
            if !env.storage().instance().has(&symbol_short!("revoked")) {
                panic!("EpochNotRevoked");
            }
            env.storage().persistent().set(&id, &true);
        }
        /// Test knobs: still inside the timeout window / the epoch was revoked.
        pub fn set_flag(env: Env, flag: Symbol) {
            env.storage().instance().set(&flag, &true);
        }
    }

    struct T {
        env: Env,
        admin: Address,
        vrf: Address,
        c: VrfSamplingContractClient<'static>,
    }

    fn setup() -> T {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let vrf = env.register(MockVrf, ());
        let id = env.register(VrfSamplingContract, (&admin, &vrf));
        let c = VrfSamplingContractClient::new(&env, &id);
        T { env, admin, vrf, c }
    }

    fn beta(env: &Env) -> BytesN<32> {
        BytesN::from_array(env, &[7u8; 32])
    }

    #[test]
    fn vrf_contract_cannot_change_while_a_sample_is_pending() {
        let t = setup();
        let new_vrf = t.env.register(MockVrf, ());
        let id = t.c.request_sample(&t.admin, &100);
        assert_eq!(t.c.pending_samples(), 1);
        assert!(t.c.try_set_vrf_contract(&t.admin, &new_vrf).is_err());

        // Delivered: nothing pending any more, the switch is allowed.
        t.c.on_vrf(&id, &beta(&t.env), &beta(&t.env));
        assert_eq!(t.c.pending_samples(), 0);
        t.c.set_vrf_contract(&t.admin, &new_vrf);
        assert_eq!(t.c.vrf_contract(), new_vrf);
    }

    #[test]
    fn samples_of_the_old_and_new_vrf_contract_do_not_collide() {
        let t = setup();
        let id_old = t.c.request_sample(&t.admin, &100);
        t.c.on_vrf(&id_old, &beta(&t.env), &beta(&t.env));
        let old_sample = t.c.get_sample(&id_old);

        let new_vrf = t.env.register(MockVrf, ());
        t.c.set_vrf_contract(&t.admin, &new_vrf);
        // The new VRF contract hands out the same id again.
        let id_new = t.c.request_sample(&t.admin, &1_000_000);
        assert_eq!(id_new, id_old);
        t.c.on_vrf(&id_new, &beta(&t.env), &beta(&t.env));

        assert_eq!(t.c.get_sample_of(&t.vrf, &id_old), old_sample);
        assert_eq!(
            t.c.get_sample(&id_new),
            derive_in_range(&t.env, id_new, &beta(&t.env), 1_000_000)
        );
    }

    #[test]
    fn refund_drops_the_pending_sample_even_if_someone_else_already_refunded() {
        let t = setup();
        let a = t.c.request_sample(&t.admin, &10);
        let b = t.c.request_sample(&t.admin, &10);
        assert_eq!(t.c.pending_samples(), 2);
        t.c.refund_sample(&t.admin, &a);
        // `b` was refunded directly on the VRF contract by a third party.
        MockVrfClient::new(&t.env, &t.vrf).timeout_refund(&b);
        t.c.refund_sample(&t.admin, &b);
        assert_eq!(t.c.pending_samples(), 0);
        // A refunded sample can never be delivered afterwards.
        assert!(t.c.try_on_vrf(&a, &beta(&t.env), &beta(&t.env)).is_err());
        // Refunding twice does not push the counter below zero.
        t.c.refund_sample(&t.admin, &a);
        assert_eq!(t.c.pending_samples(), 0);
    }

    #[test]
    fn refund_of_a_revoked_epoch_does_not_wait_for_the_timeout() {
        let t = setup();
        let vrf = MockVrfClient::new(&t.env, &t.vrf);
        let a = t.c.request_sample(&t.admin, &10);
        vrf.set_flag(&symbol_short!("early"));
        // Not revoked, still inside the timeout window: nothing to refund yet.
        assert!(t.c.try_refund_sample(&t.admin, &a).is_err());
        assert_eq!(t.c.pending_samples(), 1);
        // Revoked: refunded at once through emergency_refund().
        vrf.set_flag(&symbol_short!("revoked"));
        t.c.refund_sample(&t.admin, &a);
        assert_eq!(t.c.pending_samples(), 0);
        assert!(vrf.is_refunded(&a));
    }

    #[test]
    fn only_the_admin_can_change_the_vrf_contract() {
        let t = setup();
        let stranger = Address::generate(&t.env);
        let new_vrf = t.env.register(MockVrf, ());
        assert!(t.c.try_set_vrf_contract(&stranger, &new_vrf).is_err());
    }

    /// Shared cross-implementation vectors (beta = 0x00..0x1f, request_id = 7),
    /// also asserted by the oracle contract and both SDKs.
    #[test]
    fn derive_in_range_matches_oracle_contract() {
        let env = Env::default();
        let mut b = [0u8; 32];
        for (i, x) in b.iter_mut().enumerate() {
            *x = i as u8;
        }
        let beta = BytesN::from_array(&env, &b);
        assert_eq!(derive_in_range(&env, 7, &beta, 6), 4);
        assert_eq!(derive_in_range(&env, 7, &beta, 1_000_000), 889_164);
        assert_eq!(
            derive_in_range(&env, 7, &beta, u64::MAX),
            11_798_261_183_955_500_607
        );
        assert_eq!(derive_in_range(&env, 7, &beta, 1), 0);
    }
}
