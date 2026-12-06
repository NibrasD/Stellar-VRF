#![cfg(test)]
//! V2 test suite.
//!
//! Every success-path test uses **real** cryptography: a real drand quicknet
//! beacon (round 32 427 720) and oracle proofs produced with `@noble/curves`
//! (the library the worker uses). `test_noble_vector_matches_host_computation`
//! recomputes the same proof with the Soroban host, so worker and contract are
//! checked against each other byte for byte.
extern crate std;

use crate::testkeys::{TEST_G2_TIMES_2, TEST_G2_TIMES_3};
use crate::{
    BlsVrfProof, DataKey, EpochStatus, Error, VRFOracleContract, VRFOracleContractClient,
    BLS12_381_G2_GENERATOR, EXPIRY_ROUNDS, MIN_ADMIN_TIMELOCK_SECS, MIN_ROTATION_TIMELOCK_SECS,
    POP_BLS_DST, TIMEOUT_ROUNDS, VRF_DST,
};
use soroban_sdk::crypto::bls12_381::{Bls12381Fr, Bls12381G2Affine};
use soroban_sdk::testutils::storage::Persistent as _;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Bytes, BytesN, Env, IntoVal, Symbol, TryFromVal, Val};

// ═══════════════════════════════════════════════════════════════════════════════
// FIXTURE
// ═══════════════════════════════════════════════════════════════════════════════

const GENESIS: u64 = 1_692_803_367;
const PERIOD: u32 = 3;
const OFFSET: u32 = 4;
const ROUND: u64 = 32_427_720;
const CONTEXT: &[u8] = b"Nonzero-fee Mainnet CPU Profiling 2026";
const FEE: i128 = 2_000_000;
const MAX_FEE: i128 = 20_000_000;

struct T {
    env: Env,
    client: VRFOracleContractClient<'static>,
    admin: Address,
    operator: Address,
    token: Address,
}

/// Ledger timestamp at which a new request is bound to `ROUND`.
fn request_ts() -> u64 {
    GENESIS + (ROUND - OFFSET as u64 - 1) * PERIOD as u64
}

/// Timestamp at which drand round `round` is current.
fn ts_of_round(round: u64) -> u64 {
    GENESIS + (round - 1) * PERIOD as u64
}

fn setup_with_fee(fee: i128) -> T {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(request_ts());
    env.ledger().set_sequence_number(1_000);

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = sac.address();

    let id = env.register(
        VRFOracleContract,
        (
            &admin,
            &BytesN::from_array(&env, &E1_PK),
            &operator,
            &BytesN::from_array(&env, &FIX_DRAND_PK),
            &GENESIS,
            &PERIOD,
            &OFFSET,
            &token,
            &fee,
            &MIN_ROTATION_TIMELOCK_SECS,
            &MIN_ADMIN_TIMELOCK_SECS,
            &MAX_FEE,
        ),
    );
    let client = VRFOracleContractClient::new(&env, &id);
    T {
        env,
        client,
        admin,
        operator,
        token,
    }
}

fn setup() -> T {
    setup_with_fee(0)
}

/// Requests in these tests come from one fixed account, because a request id
/// is derived from the requester and its nonce and the proof fixtures are
/// bound to ids `FIX_ID1` (nonce 0) and `FIX_ID2` (nonce 1).
const FIX_REQUESTER: &str = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
const FIX_ID1: u64 = 7450777608292806116;
const FIX_ID2: u64 = 12819282031553731624;

fn requester(t: &T) -> Address {
    Address::from_str(&t.env, FIX_REQUESTER)
}

fn funded_requester(t: &T) -> Address {
    let r = requester(t);
    StellarAssetClient::new(&t.env, &t.token).mint(&r, &(FEE * 10));
    r
}

fn balance(t: &T, who: &Address) -> i128 {
    TokenClient::new(&t.env, &t.token).balance(who)
}

fn ctx(env: &Env) -> Bytes {
    Bytes::from_slice(env, CONTEXT)
}

fn proof(env: &Env, alpha: &[u8; 32], gamma: &[u8; 96], beta: &[u8; 32]) -> BlsVrfProof {
    BlsVrfProof {
        alpha_seed: BytesN::from_array(env, alpha),
        gamma_point: BytesN::from_array(env, gamma),
        beta_output: BytesN::from_array(env, beta),
        drand_round: ROUND,
        drand_signature: BytesN::from_array(env, &FIX_DRAND_SIG),
    }
}

/// Valid proof for request #1 in epoch 1.
fn e1_proof(env: &Env) -> BlsVrfProof {
    proof(env, &E1_ALPHA, &E1_GAMMA, &E1_BETA)
}

/// Valid proof for request #2 in epoch 2.
fn e2_proof(env: &Env) -> BlsVrfProof {
    proof(env, &E2_ALPHA, &E2_GAMMA, &E2_BETA)
}

/// A valid proof for any request, computed with the Soroban host from the
/// same public layout the worker uses. For requests whose id is not one of the
/// noble-generated fixtures (e.g. requests made by a consumer contract).
fn host_proof(t: &T, id: u64, epoch_id: u32, sk: &[u8; 32]) -> BlsVrfProof {
    use soroban_sdk::xdr::ToXdr;
    let env = &t.env;
    let sig = Bytes::from_slice(env, &FIX_DRAND_SIG);
    let mut input = Bytes::from_slice(env, crate::ALPHA_DOMAIN);
    input.append(&t.client.address.clone().to_xdr(env));
    input.append(&Bytes::from_slice(env, &id.to_be_bytes()));
    input.append(&t.client.get_context(&id));
    input.append(&Bytes::from_slice(env, &ROUND.to_be_bytes()));
    input.append(&Bytes::from_slice(
        env,
        &env.crypto().sha256(&sig).to_array(),
    ));
    input.append(&Bytes::from_slice(env, &epoch_id.to_be_bytes()));
    let alpha = env.crypto().sha256(&input).to_array();
    let bls = env.crypto().bls12_381();
    let h = bls.hash_to_g1(
        &Bytes::from_slice(env, &alpha),
        &Bytes::from_slice(env, VRF_DST),
    );
    let gamma = bls.g1_mul(&h, &fr(env, sk)).to_bytes().to_array();
    let mut beta_in = Bytes::from_slice(env, b"VREP_BETA_V1");
    beta_in.append(&Bytes::from_slice(env, &gamma));
    let beta = env.crypto().sha256(&beta_in).to_array();
    proof(env, &alpha, &gamma, &beta)
}

fn fr(env: &Env, sk: &[u8; 32]) -> Bls12381Fr {
    Bls12381Fr::from_bytes(BytesN::from_array(env, sk))
}

/// Proof of possession for `pk` as epoch `epoch_id` of `t`'s contract.
fn pop(t: &T, epoch_id: u32, sk: &[u8; 32], pk: &[u8; 192]) -> BytesN<96> {
    pop_for(&t.env, &t.client.address, epoch_id, sk, pk)
}

fn pop_for(
    env: &Env,
    contract: &Address,
    epoch_id: u32,
    sk: &[u8; 32],
    pk: &[u8; 192],
) -> BytesN<96> {
    let pk = BytesN::from_array(env, pk);
    let msg = env.as_contract(contract, || crate::pop_message(env, epoch_id, &pk));
    let bls = env.crypto().bls12_381();
    let h = bls.hash_to_g1(&msg, &Bytes::from_slice(env, POP_BLS_DST));
    bls.g1_mul(&h, &fr(env, sk)).to_bytes()
}

/// Propose + wait + execute a rotation to epoch 2 with the E2 key.
fn rotate_to_e2(t: &T) -> Address {
    let op2 = Address::generate(&t.env);
    let sig = pop(t, 2, &E2_SK, &E2_PK);
    t.client
        .propose_key_rotation(&BytesN::from_array(&t.env, &E2_PK), &op2, &sig);
    advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS);
    t.client.execute_key_rotation();
    op2
}

fn advance_ledgers(env: &Env, n: u32) {
    let seq = env.ledger().sequence();
    env.ledger().set_sequence_number(seq + n);
}

/// Let `secs` seconds of ledger close time pass (timelocks are time-based).
/// The ledger number moves too, at 5 s per ledger.
fn advance_time(env: &Env, secs: u64) {
    env.ledger().set_timestamp(env.ledger().timestamp() + secs);
    advance_ledgers(env, (secs / 5) as u32);
}

/// Data of the last event emitted by the VRF contract.
fn last_event_data(t: &T) -> Val {
    let evs = t.env.events().all().filter_by_contract(&t.client.address);
    let e = evs.events().last().expect("no event").clone();
    let soroban_sdk::xdr::ContractEventBody::V0(body) = e.body;
    Val::try_from_val(&t.env, &body.data).unwrap()
}

fn seed_beta(t: &T, id: u64, beta: [u8; 32]) {
    t.env.as_contract(&t.client.address, || {
        let ps = t.env.storage().persistent();
        ps.set(&DataKey::Fulfilled(id), &true);
        ps.set(&DataKey::Beta(id), &BytesN::from_array(&t.env, &beta));
    });
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEST CONSUMERS
// ═══════════════════════════════════════════════════════════════════════════════

mod good_consumer {
    use soroban_sdk::{contract, contractimpl, BytesN, Env};

    #[contract]
    pub struct GoodConsumer;

    #[contractimpl]
    impl GoodConsumer {
        pub fn on_vrf(env: Env, request_id: u64, beta: BytesN<32>, _alpha: BytesN<32>) {
            env.storage().instance().set(&request_id, &beta);
        }
        pub fn got(env: Env, request_id: u64) -> Option<BytesN<32>> {
            env.storage().instance().get(&request_id)
        }
    }
}

mod bad_consumer {
    use soroban_sdk::{contract, contractimpl, BytesN, Env};

    #[contract]
    pub struct PanicConsumer;

    #[contractimpl]
    impl PanicConsumer {
        pub fn on_vrf(_env: Env, _request_id: u64, _beta: BytesN<32>, _alpha: BytesN<32>) {
            panic!("consumer failure");
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CRYPTO CROSS-CHECK
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_noble_vector_matches_host_computation() {
    let env = Env::default();
    let bls = env.crypto().bls12_381();
    let g2 = Bls12381G2Affine::from_bytes(BytesN::from_array(&env, &BLS12_381_G2_GENERATOR));
    for (sk, pk, alpha, gamma) in [
        (&E1_SK, &E1_PK, &E1_ALPHA, &E1_GAMMA),
        (&E2_SK, &E2_PK, &E2_ALPHA, &E2_GAMMA),
    ] {
        assert_eq!(bls.g2_mul(&g2, &fr(&env, sk)).to_bytes().to_array(), *pk);
        let h = bls.hash_to_g1(
            &Bytes::from_slice(&env, alpha),
            &Bytes::from_slice(&env, VRF_DST),
        );
        assert_eq!(bls.g1_mul(&h, &fr(&env, sk)).to_bytes().to_array(), *gamma);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONSTRUCTOR
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_init_getters() {
    let t = setup_with_fee(FEE);
    assert_eq!(t.client.admin(), t.admin);
    assert_eq!(t.client.oracle_address(), t.operator);
    assert_eq!(t.client.oracle_pk(), BytesN::from_array(&t.env, &E1_PK));
    assert_eq!(
        t.client.drand_pk(),
        BytesN::from_array(&t.env, &FIX_DRAND_PK)
    );
    assert_eq!(t.client.drand_genesis_time(), GENESIS);
    assert_eq!(t.client.drand_period(), PERIOD);
    assert_eq!(t.client.round_offset(), OFFSET);
    assert_eq!(t.client.fee(), (t.token.clone(), FEE));
    assert_eq!(t.client.current_epoch_id(), 1);
    assert_eq!(t.client.epoch_status(&1), EpochStatus::Active);
    assert_eq!(t.client.contract_version(), 2);
    assert_eq!(t.client.timeout_rounds(), TIMEOUT_ROUNDS);
    assert_eq!(t.client.expiry_rounds(), EXPIRY_ROUNDS);
    assert!(t.client.pending_rotation().is_none());
    assert!(t.client.pending_admin_transfer().is_none());
}

fn try_construct(
    admin_is_operator: bool,
    oracle_pk: [u8; 192],
    drand_pk: [u8; 192],
    offset: u32,
    rot: u64,
    adm: u64,
) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let operator = if admin_is_operator {
        admin.clone()
    } else {
        Address::generate(&env)
    };
    env.register(
        VRFOracleContract,
        (
            &admin,
            &BytesN::from_array(&env, &oracle_pk),
            &operator,
            &BytesN::from_array(&env, &drand_pk),
            &GENESIS,
            &PERIOD,
            &offset,
            &Address::generate(&env),
            &0i128,
            &rot,
            &adm,
            &MAX_FEE,
        ),
    );
}

const ROT: u64 = MIN_ROTATION_TIMELOCK_SECS;
const ADM: u64 = MIN_ADMIN_TIMELOCK_SECS;

#[test]
#[should_panic(expected = "Error(Contract, #1002)")] // AdminIsOperator
fn test_init_rejects_admin_eq_operator() {
    try_construct(true, E1_PK, FIX_DRAND_PK, OFFSET, ROT, ADM);
}

#[test]
#[should_panic(expected = "Error(Contract, #1005)")] // RoundOffsetBelowMinimum
fn test_init_rejects_low_round_offset() {
    try_construct(false, E1_PK, FIX_DRAND_PK, 3, ROT, ADM);
}

#[test]
#[should_panic(expected = "Error(Contract, #1003)")] // TimelockBelowMinimum
fn test_init_rejects_low_rotation_timelock() {
    try_construct(false, E1_PK, FIX_DRAND_PK, OFFSET, ROT - 1, ADM);
}

#[test]
#[should_panic(expected = "Error(Contract, #1003)")] // TimelockBelowMinimum
fn test_init_rejects_low_admin_timelock() {
    try_construct(false, E1_PK, FIX_DRAND_PK, OFFSET, ROT, ADM - 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #1010)")] // OracleKeyEqualsDrandKey
fn test_init_rejects_identical_keys() {
    try_construct(false, TEST_G2_TIMES_2, TEST_G2_TIMES_2, OFFSET, ROT, ADM);
}

#[test]
#[should_panic(expected = "Error(Contract, #1008)")] // KeyIsGenerator
fn test_init_rejects_generator_key() {
    try_construct(
        false,
        BLS12_381_G2_GENERATOR,
        FIX_DRAND_PK,
        OFFSET,
        ROT,
        ADM,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1007)")] // KeyIsInfinity
fn test_init_rejects_infinity_drand_key() {
    let mut inf = [0u8; 192];
    inf[0] = 0x40;
    try_construct(false, E1_PK, inf, OFFSET, ROT, ADM);
}

// ═══════════════════════════════════════════════════════════════════════════════
// REQUEST
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_request_binds_round_epoch_and_escrows_fee() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let before = balance(&t, &r);
    let id = t.client.request(&ctx(&t.env), &r);
    assert_eq!(id, FIX_ID1);
    assert_eq!(t.client.request_round(&id), ROUND);
    assert_eq!(t.client.request_epoch(&id), 1);
    assert_eq!(t.client.requester_of(&id), r);
    assert_eq!(t.client.get_context(&id), ctx(&t.env));
    assert!(!t.client.is_fulfilled(&id));
    assert!(!t.client.is_refunded(&id));
    assert!(t.client.callback_of(&id).is_none());
    assert_eq!(balance(&t, &r), before - FEE);
    assert_eq!(balance(&t, &t.client.address), FEE);
    assert_eq!(t.client.request(&ctx(&t.env), &r), FIX_ID2);
}

// ── Request ids (audit finding M-3) ─────────────────────────────────────────

#[test]
fn test_request_ids_do_not_depend_on_other_requesters() {
    // The id of A's n-th request is the same whether or not B requested
    // first. This is what lets several requesters succeed in one ledger: each
    // transaction can declare its storage keys without knowing about the others.
    let a = |t: &T| requester(t);
    let b = |t: &T| {
        Address::from_str(
            &t.env,
            "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
        )
    };

    let t1 = setup();
    let a1 = t1.client.request(&ctx(&t1.env), &a(&t1));
    let b1 = t1.client.request(&ctx(&t1.env), &b(&t1));
    let a2 = t1.client.request(&ctx(&t1.env), &a(&t1));

    let t2 = setup();
    let b1x = t2.client.request(&ctx(&t2.env), &b(&t2));
    let a1x = t2.client.request(&ctx(&t2.env), &a(&t2));
    let a2x = t2.client.request(&ctx(&t2.env), &a(&t2));

    assert_eq!((a1, a2, b1), (a1x, a2x, b1x));
    assert_eq!((a1, a2), (FIX_ID1, FIX_ID2));
    assert!(a1 != b1 && a1 != a2 && a2 != b1);
}

#[test]
fn test_request_id_collision_skips_to_next_nonce() {
    // Simulate another request already holding the id this requester would
    // get. The request must still succeed, under the next free id.
    let t = setup();
    t.env.as_contract(&t.client.address, || {
        t.env
            .storage()
            .persistent()
            .set(&DataKey::Requester(FIX_ID1), &Address::generate(&t.env));
    });
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    assert_eq!(id, FIX_ID2);
    assert_eq!(t.client.requester_of(&id), requester(&t));
}

#[test]
fn test_request_does_not_write_default_flags() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env.as_contract(&t.client.address, || {
        assert!(!t.env.storage().persistent().has(&DataKey::Fulfilled(id)));
        assert!(!t.env.storage().persistent().has(&DataKey::Refunded(id)));
    });
}

#[test]
fn test_request_event_carries_epoch_and_round() {
    let t = setup();
    let r = requester(&t);
    let id = t.client.request(&ctx(&t.env), &r);
    let data = last_event_data(&t);
    let (eid, who, epoch, round): (u64, Address, u32, u64) =
        <(u64, Address, u32, u64)>::try_from_val(&t.env, &data).unwrap();
    assert_eq!((eid, who, epoch, round), (id, r, 1, ROUND));
}

#[test]
#[should_panic(expected = "Error(Contract, #1022)")] // ContextTooLong
fn test_request_oversized_context_rejected() {
    let t = setup();
    let big = Bytes::from_slice(&t.env, &[0u8; 1025]);
    t.client.request(&big, &requester(&t));
}

#[test]
#[should_panic(expected = "Error(Contract, #1021)")] // CallbackNotRequester
fn test_request_with_callback_requester_mismatch_rejected() {
    let t = setup();
    t.client.request_with_callback(
        &ctx(&t.env),
        &Address::generate(&t.env),
        &Address::generate(&t.env),
        &Symbol::new(&t.env, "on_vrf"),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1020)")] // CallbackFnNotOnVrf
fn test_request_with_callback_wrong_fn_rejected() {
    let t = setup();
    let r = requester(&t);
    t.client
        .request_with_callback(&ctx(&t.env), &r, &r, &Symbol::new(&t.env, "steal"));
}

/// An account has no code to call: such a callback could never be delivered.
#[test]
fn test_request_with_callback_to_an_account_rejected() {
    let t = setup();
    let account = Address::from_str(
        &t.env,
        "GA6HYAVWPVOVB4XJHGUZSDHRVYOKLPU4JAHYPXZRSJWO2PM4HSCNKP5P",
    );
    assert_eq!(
        t.client.try_request_with_callback(
            &ctx(&t.env),
            &account,
            &account,
            &Symbol::new(&t.env, "on_vrf")
        ),
        Err(Ok(code(Error::CallbackNotContract)))
    );
    // A plain request from an account is of course fine.
    t.client.request(&ctx(&t.env), &account);
}

#[test]
#[should_panic(expected = "Error(Contract, #1023)")] // EpochNotActive
fn test_revoked_active_epoch_blocks_requests() {
    let t = setup();
    t.client.revoke_epoch(&1);
    t.client.request(&ctx(&t.env), &requester(&t));
}

#[test]
fn test_epoch_ttl_is_extended_by_requests() {
    let t = setup();
    let r = requester(&t);
    let ttl = |t: &T| {
        t.env.as_contract(&t.client.address, || {
            t.env.storage().persistent().get_ttl(&DataKey::Epoch(1))
        })
    };
    // Let the epoch entry age past the extension threshold, then request.
    advance_ledgers(&t.env, 518_400 - 17_000);
    let aged = ttl(&t);
    assert!(aged < 17_280, "precondition: entry is below the threshold");
    t.client.request(&ctx(&t.env), &r);
    assert!(ttl(&t) >= 518_400 - 1, "request must extend the epoch TTL");
}

// ═══════════════════════════════════════════════════════════════════════════════
// FULFILL
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_fulfill_real_proof_succeeds_and_pays_operator() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let id = t.client.request(&ctx(&t.env), &r);
    t.client.fulfill(&id, &e1_proof(&t.env));

    // Events are those of the last invocation: check them first.
    let data = last_event_data(&t);
    let (eid, beta, epoch): (u64, BytesN<32>, u32) =
        <(u64, BytesN<32>, u32)>::try_from_val(&t.env, &data).unwrap();
    assert_eq!((eid, epoch), (id, 1));
    assert_eq!(beta, BytesN::from_array(&t.env, &E1_BETA));

    assert!(t.client.is_fulfilled(&id));
    assert_eq!(t.client.get_beta(&id), BytesN::from_array(&t.env, &E1_BETA));
    assert_eq!(t.client.get_proof(&id), e1_proof(&t.env));
    assert_eq!(balance(&t, &t.operator), FEE);
    assert_eq!(balance(&t, &t.client.address), 0);
}

#[test]
fn test_fulfill_requires_operator_auth() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env.set_auths(&[]);
    assert!(t.client.try_fulfill(&id, &e1_proof(&t.env)).is_err());
    assert!(!t.client.is_fulfilled(&id));
}

#[test]
fn test_fulfill_records_operator_auth() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.operator);
}

#[test]
#[should_panic(expected = "Error(Contract, #1031)")] // AlreadyFulfilled
fn test_fulfill_duplicate_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    t.client.fulfill(&id, &e1_proof(&t.env));
}

#[test]
#[should_panic(expected = "Error(Contract, #1030)")] // RequestNotFound
fn test_fulfill_unknown_request_rejected() {
    let t = setup();
    t.client.fulfill(&9, &e1_proof(&t.env));
}

#[test]
#[should_panic(expected = "Error(Contract, #1041)")] // RoundMismatch
fn test_fulfill_wrong_round_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    let mut p = e1_proof(&t.env);
    p.drand_round = ROUND + 1;
    t.client.fulfill(&id, &p);
}

#[test]
#[should_panic(expected = "Error(Contract, #1043)")] // DrandSignatureInvalid
fn test_fulfill_forged_drand_signature_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    let mut p = e1_proof(&t.env);
    // A valid G1 point that is not drand's signature (the alpha-derived gamma).
    p.drand_signature = BytesN::from_array(&t.env, &E2_GAMMA);
    t.client.fulfill(&id, &p);
}

#[test]
#[should_panic(expected = "Error(Contract, #1044)")] // AlphaMismatch
fn test_fulfill_tampered_alpha_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    let mut a = E1_ALPHA;
    a[0] ^= 1;
    t.client
        .fulfill(&id, &proof(&t.env, &a, &E1_GAMMA, &E1_BETA));
}

#[test]
#[should_panic(expected = "Error(Contract, #1044)")] // AlphaMismatch
fn test_fulfill_other_request_proof_rejected() {
    // A valid proof for request #1 cannot be replayed on request #2.
    let t = setup();
    let r = requester(&t);
    t.client.request(&ctx(&t.env), &r);
    let id2 = t.client.request(&ctx(&t.env), &r);
    t.client.fulfill(&id2, &e1_proof(&t.env));
}

#[test]
#[should_panic(expected = "Error(Contract, #1045)")] // VrfProofInvalid
fn test_fulfill_gamma_from_wrong_key_rejected() {
    // Correct alpha, but gamma computed with the epoch-2 key.
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    let env = &t.env;
    let bls = env.crypto().bls12_381();
    let h = bls.hash_to_g1(
        &Bytes::from_slice(env, &E1_ALPHA),
        &Bytes::from_slice(env, VRF_DST),
    );
    let wrong_gamma = bls.g1_mul(&h, &fr(env, &E2_SK)).to_bytes().to_array();
    t.client
        .fulfill(&id, &proof(env, &E1_ALPHA, &wrong_gamma, &E1_BETA));
}

#[test]
#[should_panic(expected = "Error(Contract, #1046)")] // BetaMismatch
fn test_fulfill_tampered_beta_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    let mut b = E1_BETA;
    b[31] ^= 1;
    t.client
        .fulfill(&id, &proof(&t.env, &E1_ALPHA, &E1_GAMMA, &b));
}

#[test]
#[should_panic(expected = "Error(Contract, #1040)")] // EpochRevoked
fn test_fulfill_revoked_epoch_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.revoke_epoch(&1);
    t.client.fulfill(&id, &e1_proof(&t.env));
}

#[test]
#[should_panic(expected = "Error(Contract, #1032)")] // AlreadyRefunded
fn test_fulfill_after_refund_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id);
    t.client.fulfill(&id, &e1_proof(&t.env));
}

// ── Fulfillment window (audit finding H-1) ──────────────────────────────────

#[test]
fn test_fulfill_and_refund_windows_are_disjoint() {
    // At every ledger time exactly one of fulfill / requester-refund can
    // succeed. Otherwise a requester could watch a late fulfill transaction
    // and refund first whenever it dislikes the output.
    let t = setup();
    let r = requester(&t);
    let id = t.client.request(&ctx(&t.env), &r);

    // Last round of the fulfillment window: refund is rejected, fulfill works.
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS));
    assert!(t.client.try_timeout_refund(&id).is_err());
    t.client.fulfill(&id, &e1_proof(&t.env));
    assert!(t.client.is_fulfilled(&id));
}

#[test]
#[should_panic(expected = "Error(Contract, #1042)")] // FulfillmentWindowClosed
fn test_fulfill_after_window_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.fulfill(&id, &e1_proof(&t.env));
}

#[test]
fn test_late_valid_proof_cannot_beat_refund() {
    // One round after the window: the (valid) proof is rejected and the
    // refund goes through. No ordering of the two transactions lets the
    // requester pick between "accept this output" and "refund".
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    assert!(t.client.try_fulfill(&id, &e1_proof(&t.env)).is_err());
    t.client.timeout_refund(&id);
    assert!(t.client.is_refunded(&id));
    assert!(!t.client.is_fulfilled(&id));
}

// ── Alpha is bound to the contract (audit finding L-1) ──────────────────────

#[test]
#[should_panic(expected = "Error(Contract, #1044)")] // AlphaMismatch
fn test_proof_for_another_deployment_rejected() {
    // Same oracle key, same drand key, same request id / context / round /
    // epoch, but a different contract instance: the proof must not carry over.
    let t = setup();
    let other = t.env.register(
        VRFOracleContract,
        (
            &t.admin,
            &BytesN::from_array(&t.env, &E1_PK),
            &t.operator,
            &BytesN::from_array(&t.env, &FIX_DRAND_PK),
            &GENESIS,
            &PERIOD,
            &OFFSET,
            &t.token,
            &0i128,
            &MIN_ROTATION_TIMELOCK_SECS,
            &MIN_ADMIN_TIMELOCK_SECS,
            &MAX_FEE,
        ),
    );
    let other = VRFOracleContractClient::new(&t.env, &other);
    let id = other.request(&ctx(&t.env), &requester(&t));
    assert_eq!(
        id, FIX_ID1,
        "nonces are per contract: same id as on the first"
    );
    assert_eq!(other.request_round(&id), ROUND);
    other.fulfill(&id, &e1_proof(&t.env));
}

// ── Role separation survives an admin transfer (audit finding L-2) ──────────

#[test]
fn test_rotation_cannot_make_operator_equal_admin_after_admin_transfer() {
    let t = setup();
    let x = Address::generate(&t.env);
    // Rotation to operator X is proposed while X is not the admin...
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client
        .propose_key_rotation(&BytesN::from_array(&t.env, &E2_PK), &x, &sig);
    // ...then the admin role is transferred to X...
    t.client.propose_admin_transfer(&x);
    advance_time(&t.env, MIN_ADMIN_TIMELOCK_SECS);
    t.client.execute_admin_transfer();
    assert_eq!(t.client.admin(), x);
    // ...so executing the rotation would make admin == operator. Refused.
    assert!(t.client.try_execute_key_rotation().is_err());
    assert_eq!(t.client.current_epoch_id(), 1);
}

#[test]
fn test_fulfill_core_budget() {
    let t = setup_with_fee(FEE);
    let id = t.client.request(&ctx(&t.env), &funded_requester(&t));
    t.env.cost_estimate().budget().reset_unlimited();
    t.client.fulfill(&id, &e1_proof(&t.env));
    let cpu = t.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("fulfill CPU instructions (with fee transfer): {}", cpu);
    assert!(cpu < 75_000_000, "fulfill used {} CPU instructions", cpu);
}

// ═══════════════════════════════════════════════════════════════════════════════
// CALLBACK DELIVERY
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_fulfill_does_not_run_callback_and_deliver_does() {
    let t = setup();
    let consumer = t.env.register(good_consumer::GoodConsumer, ());
    let cc = good_consumer::GoodConsumerClient::new(&t.env, &consumer);
    let id = t.client.request_with_callback(
        &ctx(&t.env),
        &consumer,
        &consumer,
        &Symbol::new(&t.env, "on_vrf"),
    );
    assert!(t.client.callback_of(&id).is_some());

    let p = host_proof(&t, id, 1, &E1_SK);
    t.client.fulfill(&id, &p);
    assert!(cc.got(&id).is_none(), "fulfill must not run consumer code");
    assert!(t.client.callback_of(&id).is_some());

    t.client.deliver(&id);
    assert_eq!(cc.got(&id), Some(p.beta_output.clone()));
    assert!(t.client.callback_of(&id).is_none());
    assert!(t.client.try_deliver(&id).is_err(), "delivered only once");
}

#[test]
fn test_failing_callback_cannot_undo_result_and_stays_retryable() {
    let t = setup();
    let consumer = t.env.register(bad_consumer::PanicConsumer, ());
    let id = t.client.request_with_callback(
        &ctx(&t.env),
        &consumer,
        &consumer,
        &Symbol::new(&t.env, "on_vrf"),
    );
    let p = host_proof(&t, id, 1, &E1_SK);
    t.client.fulfill(&id, &p);
    assert!(t.client.try_deliver(&id).is_err());
    assert!(t.client.is_fulfilled(&id));
    assert_eq!(t.client.get_beta(&id), p.beta_output);
    assert!(t.client.callback_of(&id).is_some(), "still pending");
    // The request is final: it can no longer be refunded.
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + EXPIRY_ROUNDS + 1));
    assert!(t.client.try_timeout_refund(&id).is_err());
}

#[test]
#[should_panic(expected = "Error(Contract, #1033)")] // NotFulfilled
fn test_deliver_before_fulfill_rejected() {
    let t = setup();
    let consumer = t.env.register(good_consumer::GoodConsumer, ());
    let id = t.client.request_with_callback(
        &ctx(&t.env),
        &consumer,
        &consumer,
        &Symbol::new(&t.env, "on_vrf"),
    );
    t.client.deliver(&id);
}

#[test]
fn test_cleanup_waits_for_delivery_and_keeps_beta() {
    let t = setup();
    let consumer = t.env.register(good_consumer::GoodConsumer, ());
    let id = t.client.request_with_callback(
        &ctx(&t.env),
        &consumer,
        &consumer,
        &Symbol::new(&t.env, "on_vrf"),
    );
    let p = host_proof(&t, id, 1, &E1_SK);
    t.client.fulfill(&id, &p);
    // The operator cannot cancel delivery by cleaning up first.
    assert!(t.client.try_cleanup_proof(&id, &t.operator).is_err());
    t.client.deliver(&id);
    t.client.cleanup_proof(&id, &t.operator);
    assert!(t.client.try_get_proof(&id).is_err());
    assert!(t.client.is_fulfilled(&id));
    assert_eq!(t.client.get_beta(&id), p.beta_output);
}

#[test]
#[should_panic(expected = "Error(Contract, #1053)")] // NotRequesterOrOperator
fn test_cleanup_by_stranger_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    t.client.cleanup_proof(&id, &Address::generate(&t.env));
}

// ═══════════════════════════════════════════════════════════════════════════════
// REFUNDS
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
#[should_panic(expected = "Error(Contract, #1060)")] // TimeoutNotReached
fn test_timeout_refund_too_early() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS));
    t.client.timeout_refund(&id);
}

#[test]
fn test_timeout_refund_needs_requester_before_expiry() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let before = balance(&t, &r);
    let id = t.client.request(&ctx(&t.env), &r);
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id);
    assert!(t.env.auths().iter().any(|(a, _)| *a == r));
    assert!(t.client.is_refunded(&id));
    assert_eq!(balance(&t, &r), before);
}

#[test]
fn test_timeout_refund_permissionless_after_expiry() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let before = balance(&t, &r);
    let id = t.client.request(&ctx(&t.env), &r);
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + EXPIRY_ROUNDS + 1));
    t.client.timeout_refund(&id);
    assert!(
        !t.env.auths().iter().any(|(a, _)| *a == r),
        "requester authorization not required after expiry"
    );
    assert_eq!(balance(&t, &r), before, "fee goes back to the requester");
}

#[test]
fn test_timeout_refund_before_expiry_fails_without_requester_auth() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.env.set_auths(&[]);
    assert!(t.client.try_timeout_refund(&id).is_err());
}

#[test]
#[should_panic(expected = "Error(Contract, #1032)")] // AlreadyRefunded
fn test_timeout_refund_double_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id);
    t.client.timeout_refund(&id);
}

#[test]
#[should_panic(expected = "Error(Contract, #1031)")] // AlreadyFulfilled
fn test_timeout_refund_after_fulfill_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id);
}

#[test]
fn test_emergency_refund_on_revoked_epoch() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let before = balance(&t, &r);
    let id = t.client.request(&ctx(&t.env), &r);
    t.client.revoke_epoch(&1);
    t.client.emergency_refund(&id);
    assert!(t.client.is_refunded(&id));
    assert_eq!(balance(&t, &r), before);
    assert!(t.client.try_emergency_refund(&id).is_err());
}

#[test]
#[should_panic(expected = "Error(Contract, #1061)")] // EpochNotRevoked
fn test_emergency_refund_on_active_epoch_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.emergency_refund(&id);
}

// ═══════════════════════════════════════════════════════════════════════════════
// KEY ROTATION
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_rotation_keeps_pending_requests_on_their_epoch() {
    let t = setup();
    let r = requester(&t);
    // The rotation is proposed one timelock before the moment of the requests.
    let now = t.env.ledger().timestamp();
    t.env
        .ledger()
        .set_timestamp(now - MIN_ROTATION_TIMELOCK_SECS);
    let op2 = Address::generate(&t.env);
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client
        .propose_key_rotation(&BytesN::from_array(&t.env, &E2_PK), &op2, &sig);
    t.env.ledger().set_timestamp(now);
    // Request #1 is made just before the rotation executes: bound to epoch 1.
    let id1 = t.client.request(&ctx(&t.env), &r);
    assert_eq!(t.client.request_epoch(&id1), 1);
    t.client.execute_key_rotation();
    assert_eq!(t.client.current_epoch_id(), 2);
    assert_eq!(t.client.epoch_status(&1), EpochStatus::Superseded);
    assert_eq!(t.client.oracle_address(), op2);

    // Request #2 is bound to epoch 2.
    let id2 = t.client.request(&ctx(&t.env), &r);
    assert_eq!(t.client.request_epoch(&id2), 2);

    // #1 is still verified against the epoch-1 key and paid by its operator...
    t.client.fulfill(&id1, &e1_proof(&t.env));
    assert_eq!(t.env.auths()[0].0, t.operator);
    // ...and #2 against the epoch-2 key.
    t.client.fulfill(&id2, &e2_proof(&t.env));
    assert_eq!(t.env.auths()[0].0, op2);
    assert_eq!(
        t.client.get_beta(&id2),
        BytesN::from_array(&t.env, &E2_BETA)
    );
}

#[test]
fn test_new_key_cannot_fulfill_old_epoch_request() {
    // The heart of the epoch design: rotating keys cannot change the output
    // of a request created before the rotation.
    let t = setup();
    let id1 = t.client.request(&ctx(&t.env), &requester(&t));
    rotate_to_e2(&t);
    let env = &t.env;
    let bls = env.crypto().bls12_381();
    let h = bls.hash_to_g1(
        &Bytes::from_slice(env, &E1_ALPHA),
        &Bytes::from_slice(env, VRF_DST),
    );
    let gamma = bls.g1_mul(&h, &fr(env, &E2_SK)).to_bytes().to_array();
    let mut beta_in = Bytes::from_slice(env, b"VREP_BETA_V1");
    beta_in.append(&Bytes::from_slice(env, &gamma));
    let beta = env.crypto().sha256(&beta_in).to_array();
    assert!(t
        .client
        .try_fulfill(&id1, &proof(env, &E1_ALPHA, &gamma, &beta))
        .is_err());
}

#[test]
#[should_panic(expected = "Error(Contract, #1072)")] // TimelockNotElapsed
fn test_rotation_before_timelock_rejected() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS - 1);
    t.client.execute_key_rotation();
}

#[test]
#[should_panic(expected = "Error(Contract, #1073)")] // PopInvalid
fn test_rotation_pop_for_other_epoch_rejected() {
    let t = setup();
    let sig = pop(&t, 3, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1073)")] // PopInvalid
fn test_rotation_pop_from_other_contract_rejected() {
    let t = setup();
    // A second instance in the same environment.
    let other = t.env.register(
        VRFOracleContract,
        (
            &t.admin,
            &BytesN::from_array(&t.env, &E1_PK),
            &t.operator,
            &BytesN::from_array(&t.env, &FIX_DRAND_PK),
            &GENESIS,
            &PERIOD,
            &OFFSET,
            &t.token,
            &0i128,
            &MIN_ROTATION_TIMELOCK_SECS,
            &MIN_ADMIN_TIMELOCK_SECS,
            &MAX_FEE,
        ),
    );
    assert_ne!(other, t.client.address);
    // Same epoch id, same key, but signed for the other instance.
    let sig = pop_for(&t.env, &other, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1002)")] // AdminIsOperator
fn test_rotation_operator_eq_admin_rejected() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client
        .propose_key_rotation(&BytesN::from_array(&t.env, &E2_PK), &t.admin, &sig);
}

/// Admin functions take no admin argument: the contract reads the admin from
/// its own storage and requires that address's authorization.
#[test]
fn test_admin_functions_need_the_stored_admins_authorization() {
    let t = setup_with_fee(FEE);
    let new_operator = Address::generate(&t.env);
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    let pk = BytesN::from_array(&t.env, &E2_PK);

    // With nobody's authorization, every proposal and the revocation are refused.
    t.env.set_auths(&[]);
    assert!(t
        .client
        .try_propose_key_rotation(&pk, &new_operator, &sig)
        .is_err());
    assert!(t.client.try_propose_fee_change(&NEW_FEE).is_err());
    assert!(t
        .client
        .try_propose_admin_transfer(&Address::generate(&t.env))
        .is_err());
    assert!(t.client.try_revoke_epoch(&1).is_err());

    // The operator's authorization is not the admin's.
    t.env.mock_auths(&[MockAuth {
        address: &t.operator,
        invoke: &MockAuthInvoke {
            contract: &t.client.address,
            fn_name: "revoke_epoch",
            args: (1u32,).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client.try_revoke_epoch(&1).is_err());
    t.env.mock_auths(&[MockAuth {
        address: &t.operator,
        invoke: &MockAuthInvoke {
            contract: &t.client.address,
            fn_name: "propose_fee_change",
            args: (NEW_FEE,).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(t.client.try_propose_fee_change(&NEW_FEE).is_err());

    // Nothing changed.
    t.env.mock_all_auths();
    assert_eq!(t.client.epoch_status(&1), EpochStatus::Active);
    assert!(t.client.pending_rotation().is_none());
    assert!(t.client.pending_fee_change().is_none());
    assert!(t.client.pending_admin_transfer().is_none());

    // Pending proposals cannot be executed or cancelled without the admin either.
    t.client.propose_key_rotation(&pk, &new_operator, &sig);
    t.client.propose_fee_change(&NEW_FEE);
    t.client.propose_admin_transfer(&Address::generate(&t.env));
    advance_time(&t.env, MIN_ADMIN_TIMELOCK_SECS);
    t.env.set_auths(&[]);
    assert!(t.client.try_execute_key_rotation().is_err());
    assert!(t.client.try_cancel_key_rotation().is_err());
    assert!(t.client.try_execute_fee_change().is_err());
    assert!(t.client.try_cancel_fee_change().is_err());
    assert!(t.client.try_execute_admin_transfer().is_err());
    assert!(t.client.try_cancel_admin_transfer().is_err());
    t.env.mock_all_auths();
    assert_eq!(t.client.current_epoch_id(), 1);
    assert_eq!(t.client.fee().1, FEE);
    assert_eq!(t.client.admin(), t.admin);

    // With the admin's authorization (and only its own) the call goes through.
    t.env.mock_auths(&[MockAuth {
        address: &t.admin,
        invoke: &MockAuthInvoke {
            contract: &t.client.address,
            fn_name: "execute_fee_change",
            args: ().into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    t.client.execute_fee_change();
    assert_eq!(t.env.auths()[0].0, t.admin);
    t.env.mock_all_auths();
    assert_eq!(t.client.fee().1, NEW_FEE);
}

#[test]
#[should_panic(expected = "Error(Contract, #1070)")] // RotationPending
fn test_concurrent_rotation_rejected() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    let pk = BytesN::from_array(&t.env, &E2_PK);
    t.client
        .propose_key_rotation(&pk, &Address::generate(&t.env), &sig);
    t.client
        .propose_key_rotation(&pk, &Address::generate(&t.env), &sig);
}

#[test]
fn test_cancel_rotation() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    t.client.cancel_key_rotation();
    assert!(t.client.pending_rotation().is_none());
    assert_eq!(t.client.current_epoch_id(), 1);
}

#[test]
fn test_many_rotations_with_abandoned_requests() {
    // Regression: abandoned (never fulfilled, never refunded) requests must not
    // be able to block key rotation.
    let t = setup();
    let r = requester(&t);
    let keys = [&TEST_G2_TIMES_2, &TEST_G2_TIMES_3, &E2_PK];
    let sks: [[u8; 32]; 3] = [
        {
            let mut s = [0u8; 32];
            s[31] = 2;
            s
        },
        {
            let mut s = [0u8; 32];
            s[31] = 3;
            s
        },
        E2_SK,
    ];
    for round in 0..6u32 {
        t.client.request(&ctx(&t.env), &r); // abandoned on purpose
        let epoch_id = round + 2;
        let i = (round as usize) % 3;
        let sig = pop(&t, epoch_id, &sks[i], keys[i]);
        t.client.propose_key_rotation(
            &BytesN::from_array(&t.env, keys[i]),
            &Address::generate(&t.env),
            &sig,
        );
        advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS);
        t.client.execute_key_rotation();
        assert_eq!(t.client.current_epoch_id(), epoch_id);
    }
}

#[test]
fn test_revoking_the_active_epoch_keeps_a_pending_rotation() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    // Half-way through the timelock the active epoch's key is found compromised.
    advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS / 2);
    t.client.revoke_epoch(&1);
    assert!(t.client.try_revoke_epoch(&1).is_err());
    assert!(t.client.try_request(&ctx(&t.env), &requester(&t)).is_err());

    // The rotation that was already on its way still stands: service resumes
    // when ITS timelock ends, not a full timelock after the revocation.
    assert_eq!(t.client.pending_rotation().unwrap().new_epoch_id, 2);
    assert!(t.client.try_execute_key_rotation().is_err());
    advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS / 2);
    t.client.execute_key_rotation();
    assert_eq!(t.client.epoch_status(&1), EpochStatus::Revoked);
    assert_eq!(t.client.current_epoch_id(), 2);
    t.client.request(&ctx(&t.env), &requester(&t));
}

#[test]
fn test_pending_rotation_can_be_cancelled_after_a_revocation() {
    let t = setup();
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    t.client.revoke_epoch(&1);
    t.client.cancel_key_rotation();
    assert!(t.client.pending_rotation().is_none());
    // A fresh proposal (epoch 3) from the revoked epoch restores service.
    let sig = pop(&t, 3, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    advance_time(&t.env, MIN_ROTATION_TIMELOCK_SECS);
    t.client.execute_key_rotation();
    assert_eq!(t.client.epoch_status(&1), EpochStatus::Revoked);
    assert_eq!(t.client.current_epoch_id(), 3);
    t.client.request(&ctx(&t.env), &requester(&t));
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN
// ═══════════════════════════════════════════════════════════════════════════════

#[test]
fn test_admin_transfer_after_timelock() {
    let t = setup();
    let new_admin = Address::generate(&t.env);
    t.client.propose_admin_transfer(&new_admin);
    assert!(t.client.try_execute_admin_transfer().is_err());
    advance_time(&t.env, MIN_ADMIN_TIMELOCK_SECS);
    t.client.execute_admin_transfer();
    assert_eq!(t.client.admin(), new_admin);
}

#[test]
#[should_panic(expected = "Error(Contract, #1002)")] // AdminIsOperator
fn test_admin_transfer_to_operator_rejected() {
    let t = setup();
    t.client.propose_admin_transfer(&t.operator);
}

#[test]
fn test_cancel_admin_transfer() {
    let t = setup();
    t.client.propose_admin_transfer(&Address::generate(&t.env));
    t.client.cancel_admin_transfer();
    assert!(t.client.pending_admin_transfer().is_none());
}

// ═══════════════════════════════════════════════════════════════════════════════
// DERIVATION (unchanged from V1; vectors shared with the SDKs)
// ═══════════════════════════════════════════════════════════════════════════════

pub(crate) const VEC_REQUEST_ID: u64 = 7;
pub(crate) const VEC_U64: u64 = 17_155_214_937_666_214_782;
pub(crate) const VEC_RANGE: [(u64, u64); 3] = [
    (6, 4),
    (1_000_000, 889_164),
    (u64::MAX, 11_798_261_183_955_500_607),
];
pub(crate) const VEC_DOMAIN_CARD1_1000: u64 = 595;

#[test]
fn test_derive_vectors_shared_with_sdks() {
    let t = setup();
    // Derivations depend only on (request id, beta): seed them directly.
    let id = VEC_REQUEST_ID;
    let mut beta = [0u8; 32];
    for (i, b) in beta.iter_mut().enumerate() {
        *b = i as u8;
    }
    seed_beta(&t, id, beta);
    assert_eq!(t.client.derive_random(&id), VEC_U64);
    for (max, want) in VEC_RANGE {
        assert_eq!(
            t.client.derive_random_in_range(&id, &max),
            want,
            "max={}",
            max
        );
    }
    let d = t
        .client
        .derive_range_for_domain(&id, &Bytes::from_slice(&t.env, b"card-1"), &1000u64);
    assert_eq!(d, VEC_DOMAIN_CARD1_1000);
}

#[test]
fn test_derive_from_real_fulfillment() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    for max in [1u64, 2, 6, 1000, u64::MAX] {
        let v = t.client.derive_random_in_range(&id, &max);
        assert!(v < max);
        assert_eq!(v, t.client.derive_random_in_range(&id, &max));
    }
    let d1 =
        t.client
            .derive_range_for_domain(&id, &Bytes::from_slice(&t.env, b"card-1"), &u64::MAX);
    let d2 =
        t.client
            .derive_range_for_domain(&id, &Bytes::from_slice(&t.env, b"card-2"), &u64::MAX);
    assert_ne!(d1, d2);
}

#[test]
#[should_panic(expected = "Error(Contract, #1033)")] // NotFulfilled
fn test_derive_requires_fulfillment() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.derive_random(&id);
}

#[test]
#[should_panic(expected = "Error(Contract, #1090)")] // MaxIsZero
fn test_derive_zero_max_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    seed_beta(&t, id, [1; 32]);
    t.client.derive_random_in_range(&id, &0);
}

#[test]
#[should_panic(expected = "Error(Contract, #1091)")] // DomainTooLong
fn test_derive_long_domain_rejected() {
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    seed_beta(&t, id, [1; 32]);
    let domain = Bytes::from_slice(&t.env, &[0x41u8; crate::MAX_DERIVE_DOMAIN_LEN as usize + 1]);
    t.client.derive_range_for_domain(&id, &domain, &10);
}

#[test]
fn test_reduce_uniform_rejection_boundary() {
    // max = 2^64 - 1: rem = 2^128 mod max = 1, so only u128::MAX is rejected.
    let max = u64::MAX;
    let mut h = [0xffu8; 32];
    h[31] = 0x00; // second half != u128::MAX
    let v = crate::reduce_uniform(&h, max).unwrap();
    // Both halves equal to u128::MAX: the only input this bound rejects.
    assert_eq!(crate::reduce_uniform(&[0xffu8; 32], max), None);
    let second = u128::from_be_bytes(h[16..32].try_into().unwrap());
    assert_eq!(v as u128, second % max as u128);
}

// ═══════════════════════════════════════════════════════════════════════════════
// GENERATED FIXTURES (see header)
// ═══════════════════════════════════════════════════════════════════════════════

const FIX_DRAND_PK: [u8; 192] = [
    0x03, 0xcf, 0x0f, 0x28, 0x96, 0xad, 0xee, 0x7e, 0xb8, 0xb5, 0xf0, 0x1f, 0xca, 0xd3, 0x91, 0x22,
    0x12, 0xc4, 0x37, 0xe0, 0x07, 0x3e, 0x91, 0x1f, 0xb9, 0x00, 0x22, 0xd3, 0xe7, 0x60, 0x18, 0x3c,
    0x8c, 0x4b, 0x45, 0x0b, 0x6a, 0x0a, 0x6c, 0x3a, 0xc6, 0xa5, 0x77, 0x6a, 0x2d, 0x10, 0x64, 0x51,
    0x0d, 0x1f, 0xec, 0x75, 0x8c, 0x92, 0x1c, 0xc2, 0x2b, 0x0e, 0x17, 0xe6, 0x3a, 0xaf, 0x4b, 0xcb,
    0x5e, 0xd6, 0x63, 0x04, 0xde, 0x9c, 0xf8, 0x09, 0xbd, 0x27, 0x4c, 0xa7, 0x3b, 0xab, 0x4a, 0xf5,
    0xa6, 0xe9, 0xc7, 0x6a, 0x4b, 0xc0, 0x9e, 0x76, 0xea, 0xe8, 0x99, 0x1e, 0xf5, 0xec, 0xe4, 0x5a,
    0x01, 0xa7, 0x14, 0xf2, 0xed, 0xb7, 0x41, 0x19, 0xa2, 0xf2, 0xb0, 0xd5, 0xa7, 0xc7, 0x5b, 0xa9,
    0x02, 0xd1, 0x63, 0x70, 0x0a, 0x61, 0xbc, 0x22, 0x4e, 0xde, 0xdd, 0x8e, 0x63, 0xae, 0xf7, 0xbe,
    0x1a, 0xaf, 0x8e, 0x93, 0xd7, 0xa9, 0x71, 0x8b, 0x04, 0x7c, 0xcd, 0xdb, 0x3e, 0xb5, 0xd6, 0x8b,
    0x0e, 0x5d, 0xb2, 0xb6, 0xbf, 0xbb, 0x01, 0xc8, 0x67, 0x74, 0x9c, 0xad, 0xff, 0xca, 0x88, 0xb3,
    0x6c, 0x24, 0xf3, 0x01, 0x2b, 0xa0, 0x9f, 0xc4, 0xd3, 0x02, 0x2c, 0x5c, 0x37, 0xdc, 0xe0, 0xf9,
    0x77, 0xd3, 0xad, 0xb5, 0xd1, 0x83, 0xc7, 0x47, 0x7c, 0x44, 0x2b, 0x1f, 0x04, 0x51, 0x52, 0x73,
];

const FIX_DRAND_SIG: [u8; 96] = [
    0x04, 0xd8, 0x55, 0xb2, 0xde, 0x9c, 0x5c, 0x21, 0xee, 0x03, 0x90, 0xb2, 0xb9, 0x18, 0x02, 0x96,
    0xa9, 0x19, 0xa1, 0xaf, 0x43, 0x51, 0xca, 0xc6, 0xfd, 0x20, 0x00, 0x7b, 0xa1, 0xc6, 0x10, 0xe0,
    0x1e, 0x5b, 0xd0, 0xeb, 0x7d, 0xc5, 0x6a, 0x79, 0x3c, 0x60, 0x2d, 0x79, 0x42, 0xbc, 0x0b, 0x3d,
    0x15, 0x76, 0x22, 0x83, 0xeb, 0x6a, 0x04, 0x5c, 0x59, 0xc0, 0xb7, 0x88, 0xae, 0x34, 0xea, 0xfc,
    0xdd, 0x6d, 0xd0, 0x87, 0x7a, 0xa5, 0x24, 0xf1, 0x8c, 0xab, 0x25, 0x84, 0x4d, 0xf9, 0x7b, 0x09,
    0xb0, 0x66, 0x0c, 0x2a, 0x92, 0xca, 0x2a, 0x28, 0x83, 0x0a, 0x94, 0x81, 0x96, 0xbb, 0xeb, 0x92,
];

const E1_SK: [u8; 32] = [
    0x4e, 0x82, 0x79, 0x6b, 0xf7, 0x17, 0x2e, 0x57, 0x1e, 0xc8, 0x8c, 0x62, 0x41, 0xf2, 0xe0, 0x97,
    0x95, 0x6e, 0xba, 0x56, 0x9a, 0x3f, 0xf9, 0xbf, 0x60, 0xb1, 0x70, 0x38, 0xb4, 0x33, 0xf4, 0x49,
];

const E1_PK: [u8; 192] = [
    0x08, 0xc8, 0x2b, 0xc4, 0x98, 0x8f, 0x2d, 0x2f, 0x0f, 0xf3, 0x1e, 0x4a, 0x95, 0x3a, 0xe4, 0xff,
    0x24, 0x22, 0xdd, 0x70, 0x47, 0x27, 0xc5, 0x9d, 0x88, 0x8e, 0x80, 0x88, 0x30, 0xeb, 0x17, 0x16,
    0x68, 0x48, 0x01, 0x46, 0xcd, 0x07, 0x38, 0x45, 0x06, 0xf3, 0xfd, 0x07, 0x80, 0xd0, 0xb0, 0x74,
    0x09, 0xc9, 0x9d, 0xb1, 0x29, 0x35, 0xbd, 0xae, 0x81, 0xc6, 0x2a, 0x95, 0x00, 0x7f, 0xe2, 0x48,
    0x34, 0x51, 0xf0, 0x8c, 0xed, 0x4f, 0x73, 0x6f, 0x39, 0x70, 0xc6, 0xab, 0xdd, 0x13, 0x58, 0x1f,
    0x71, 0x40, 0x2b, 0xa4, 0xd8, 0x7e, 0xf0, 0xa2, 0xf7, 0x49, 0x4d, 0x11, 0xdd, 0x19, 0x04, 0x6f,
    0x15, 0xd8, 0x69, 0xb4, 0xaf, 0x6e, 0x79, 0x9e, 0x90, 0x7d, 0x34, 0x28, 0x03, 0xf5, 0x4d, 0x8d,
    0x9b, 0x7b, 0xfb, 0x87, 0xfc, 0xe5, 0x0c, 0xda, 0x1d, 0x3c, 0x6a, 0x00, 0x7d, 0xde, 0x8e, 0x0c,
    0x57, 0x2b, 0x88, 0x3b, 0xc3, 0x97, 0xc9, 0x2c, 0x2e, 0xfd, 0x28, 0x2a, 0x73, 0xab, 0x64, 0xcd,
    0x15, 0xda, 0x2f, 0x31, 0x0c, 0xaf, 0x09, 0xe8, 0x21, 0xbb, 0x49, 0x50, 0x73, 0xa6, 0xbd, 0x08,
    0x0e, 0x1a, 0x6e, 0xaf, 0x88, 0xe6, 0xb3, 0xb7, 0x7e, 0x1a, 0x5c, 0x57, 0x05, 0x50, 0x00, 0xc1,
    0x44, 0xf9, 0xc5, 0xde, 0x48, 0x97, 0x8f, 0x2d, 0xa4, 0xc1, 0xfd, 0x6a, 0x18, 0xc9, 0xf1, 0xd7,
];

const E1_ALPHA: [u8; 32] = [
    0x37, 0xe6, 0x63, 0xa0, 0x6f, 0x92, 0xf4, 0xb2, 0x5c, 0xed, 0xff, 0x36, 0xdd, 0x48, 0xe3, 0x70,
    0xa7, 0x67, 0x15, 0x35, 0x56, 0xe0, 0x9c, 0xbb, 0x71, 0xbc, 0x82, 0x08, 0x0e, 0x61, 0x40, 0xa4,
];

const E1_GAMMA: [u8; 96] = [
    0x15, 0x51, 0xef, 0xbb, 0x0d, 0xd6, 0x2c, 0xb6, 0x02, 0x52, 0x0b, 0xe4, 0xa8, 0xdb, 0x15, 0xbe,
    0x55, 0x26, 0xb3, 0x42, 0x25, 0x89, 0x66, 0x5d, 0xd5, 0x91, 0xa5, 0x29, 0x2f, 0x1a, 0x0f, 0x4e,
    0x8a, 0xe5, 0x00, 0x67, 0xef, 0x05, 0x06, 0x68, 0x8b, 0x3e, 0x3b, 0x5d, 0xb7, 0xe6, 0xbd, 0x4f,
    0x08, 0x6e, 0xfb, 0x0b, 0xee, 0x89, 0xa6, 0xbe, 0x7c, 0x26, 0x84, 0x2b, 0x07, 0x6f, 0x0d, 0x79,
    0x30, 0xd8, 0xea, 0x70, 0x65, 0x30, 0xbe, 0x0b, 0x19, 0x04, 0x8f, 0xef, 0x4f, 0x53, 0x1b, 0xf1,
    0x4f, 0x75, 0x5d, 0xaf, 0x60, 0xeb, 0xdf, 0x68, 0x5b, 0x7a, 0x1a, 0x81, 0xdb, 0x57, 0xaf, 0x6b,
];

const E1_BETA: [u8; 32] = [
    0xeb, 0x8b, 0x5a, 0x76, 0x70, 0xd1, 0x58, 0xaa, 0x89, 0xe1, 0x49, 0x7e, 0xca, 0xc0, 0x0e, 0x0c,
    0x77, 0xe2, 0x01, 0xab, 0xa4, 0xc4, 0xda, 0x41, 0x68, 0x16, 0x25, 0xd5, 0x01, 0xe6, 0x53, 0x6d,
];

const E2_SK: [u8; 32] = [
    0x15, 0xf0, 0xea, 0xe9, 0xa1, 0x5c, 0x85, 0xa0, 0x0e, 0xc1, 0x65, 0x53, 0xce, 0xd0, 0x0c, 0x16,
    0x65, 0x04, 0x6a, 0x2f, 0x5b, 0xa9, 0xc6, 0xfe, 0x1f, 0x9a, 0x80, 0x2a, 0x37, 0xce, 0x20, 0xc9,
];

const E2_PK: [u8; 192] = [
    0x17, 0x84, 0xe8, 0xd7, 0x59, 0x34, 0x34, 0x75, 0x39, 0x2e, 0xd4, 0xa9, 0xa2, 0x2f, 0x30, 0x68,
    0xab, 0xb6, 0xd4, 0x4a, 0x1c, 0x83, 0x91, 0x61, 0x5c, 0xd1, 0xec, 0x91, 0x36, 0xf7, 0xa5, 0xd2,
    0x6b, 0xb5, 0xaa, 0x2e, 0xb6, 0xbc, 0x61, 0xf9, 0x47, 0x26, 0xf2, 0x87, 0xc9, 0xae, 0x87, 0xb5,
    0x08, 0x83, 0x83, 0x26, 0x5e, 0x93, 0x7b, 0xe2, 0x16, 0x0a, 0xcd, 0x91, 0x78, 0x14, 0xcf, 0x3a,
    0x6b, 0xa6, 0x03, 0xb0, 0x9b, 0xd9, 0x8d, 0x57, 0x71, 0x79, 0x54, 0x26, 0x6e, 0x56, 0x3b, 0x76,
    0x2f, 0x73, 0x1d, 0xb5, 0x1c, 0xff, 0xa2, 0x65, 0xfe, 0x37, 0x6c, 0x04, 0x5c, 0x1f, 0x9b, 0xd8,
    0x0b, 0x77, 0x5a, 0xc5, 0x6e, 0x90, 0xaa, 0xc3, 0x80, 0xc9, 0x24, 0x60, 0x2c, 0x8b, 0x2d, 0x98,
    0xc3, 0x8e, 0x47, 0xa6, 0x8e, 0x9a, 0xf3, 0xc8, 0xd1, 0x0f, 0xfc, 0x16, 0x22, 0x62, 0xcd, 0xa7,
    0xd6, 0xe0, 0x73, 0xe2, 0x7c, 0x1c, 0x75, 0x82, 0x7f, 0x46, 0xb5, 0x14, 0x02, 0xcc, 0xba, 0x63,
    0x0a, 0x5e, 0x62, 0xf2, 0xc4, 0x8d, 0xa0, 0xf6, 0xe9, 0xab, 0xc0, 0x4e, 0x23, 0x21, 0x16, 0x52,
    0x2b, 0xb2, 0x8e, 0x0b, 0xcb, 0x6e, 0x0d, 0x90, 0xf7, 0x75, 0x8b, 0x46, 0xfb, 0x07, 0x03, 0x33,
    0x5b, 0x5b, 0xda, 0x41, 0x91, 0x40, 0x1a, 0x3d, 0x24, 0x71, 0x6c, 0xb3, 0x9b, 0x40, 0xde, 0xfa,
];

const E2_ALPHA: [u8; 32] = [
    0xb8, 0xbc, 0x17, 0x6d, 0x03, 0x3e, 0xe8, 0xb9, 0x42, 0x83, 0x74, 0xb9, 0xe5, 0x29, 0x0c, 0x9a,
    0xd5, 0x87, 0x46, 0x9e, 0x8b, 0xaa, 0xc7, 0x61, 0x2c, 0x82, 0x16, 0x3f, 0xcc, 0x43, 0xdb, 0xcc,
];

const E2_GAMMA: [u8; 96] = [
    0x03, 0x6d, 0x9d, 0xe5, 0xbb, 0xd0, 0x1d, 0x67, 0xa3, 0x77, 0x37, 0xdd, 0x46, 0x04, 0x09, 0xcc,
    0x4b, 0xbb, 0x8f, 0x69, 0x0b, 0xf4, 0xcc, 0x2b, 0xd7, 0x8e, 0x1f, 0x6b, 0xef, 0x75, 0x06, 0x2a,
    0x6e, 0x06, 0x7b, 0xfa, 0x47, 0x4c, 0x3b, 0x7a, 0x1f, 0xb7, 0x34, 0x05, 0xd5, 0x1f, 0xba, 0x5f,
    0x00, 0xe7, 0x3b, 0x0f, 0xbd, 0x54, 0xe2, 0x76, 0xf2, 0x8b, 0x03, 0xd2, 0xd4, 0xb1, 0x3c, 0x99,
    0xbe, 0x57, 0x9e, 0xec, 0x0c, 0xaf, 0x31, 0xdc, 0xac, 0x21, 0x35, 0x11, 0xb3, 0x64, 0x2c, 0xe9,
    0x5c, 0x57, 0x6f, 0xb1, 0x84, 0xb6, 0x4a, 0x50, 0xbe, 0xd1, 0x7b, 0xda, 0x0b, 0x7f, 0x91, 0xa5,
];

const E2_BETA: [u8; 32] = [
    0xaa, 0x2a, 0x5c, 0x0f, 0xdf, 0x86, 0x58, 0x98, 0xd5, 0x59, 0x5f, 0x49, 0x50, 0xab, 0x72, 0x15,
    0x79, 0x6c, 0x17, 0xdf, 0x42, 0xb4, 0x96, 0xbd, 0xee, 0x56, 0x6e, 0x85, 0x0a, 0xf7, 0x6e, 0x76,
];

#[test]
fn test_pop_message_layout() {
    // Layout documented for off-chain tools (oracle-worker/v2_pop.mjs):
    // POP_DOMAIN ‖ xdr(ScVal::Address(contract)) ‖ epoch_id_be ‖ pk.
    use soroban_sdk::xdr::ToXdr;
    let t = setup();
    let pk = BytesN::from_array(&t.env, &E2_PK);
    let msg = t
        .env
        .as_contract(&t.client.address, || crate::pop_message(&t.env, 7, &pk));
    let mut want = Bytes::from_slice(&t.env, crate::POP_DOMAIN);
    want.append(&t.client.address.clone().to_xdr(&t.env));
    want.append(&Bytes::from_slice(&t.env, &7u32.to_be_bytes()));
    want.append(&Bytes::from_slice(&t.env, &E2_PK));
    assert_eq!(msg, want);
    let addr_xdr = t.client.address.clone().to_xdr(&t.env);
    let mut hex = std::string::String::new();
    for b in addr_xdr.iter() {
        hex.push_str(&std::format!("{:02x}", b));
    }
    let strkey = t.client.address.to_string();
    let mut buf = [0u8; 56];
    strkey.copy_into_slice(&mut buf);
    // Same bytes as `new Address(strkey).toScVal().toXDR()` in stellar-sdk JS
    // (checked once against @stellar/stellar-sdk 17 for this test address).
    assert_eq!(
        core::str::from_utf8(&buf).unwrap(),
        "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM"
    );
    assert_eq!(
        hex,
        "00000012000000010000000000000000000000000000000000000000000000000000000000000005"
    );
}

/// PoP produced by `oracle-worker/v2_lib.mjs` (`popSignature`) for this test
/// contract address, epoch 2 and the E2 key: the operator tool and the
/// contract agree on the message layout.
const JS_POP_E2_EPOCH2: [u8; 96] = [
    0x0b, 0x1a, 0x5a, 0x89, 0x8f, 0xe8, 0x67, 0x30, 0x16, 0x3d, 0xc6, 0x8e, 0xf2, 0x70, 0x91, 0x7b,
    0xb1, 0x96, 0x89, 0x8f, 0xc7, 0xce, 0x4b, 0x6f, 0xb7, 0x53, 0xf1, 0x42, 0x37, 0x4c, 0xb2, 0xbd,
    0x41, 0x79, 0xb9, 0xac, 0x06, 0xf1, 0xa0, 0xb3, 0xfa, 0x7e, 0xcb, 0xd7, 0x88, 0x22, 0x0a, 0x1f,
    0x07, 0xcd, 0xbc, 0x9e, 0xcc, 0x7f, 0xc7, 0x1e, 0x79, 0x11, 0x78, 0x45, 0x52, 0xe7, 0x39, 0x54,
    0xe3, 0x0a, 0xf6, 0x09, 0x41, 0xc6, 0x49, 0x65, 0x7a, 0xe0, 0x2e, 0x91, 0xb5, 0x3e, 0x28, 0x8e,
    0xa3, 0x5a, 0x41, 0xad, 0x3b, 0xaa, 0x3c, 0xc3, 0xe4, 0xe0, 0xa2, 0x8f, 0x8e, 0x54, 0xbc, 0x78,
];

#[test]
fn test_pop_from_operator_tool_accepted() {
    let t = setup();
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &BytesN::from_array(&t.env, &JS_POP_E2_EPOCH2),
    );
    assert_eq!(t.client.pending_rotation().unwrap().new_epoch_id, 2);
}

/// The V2 `fulfill` event value, byte for byte. The same hex is parsed by the
/// Rust SDK (`test_parse_v2_event_vectors`) and was built with stellar-sdk JS.
const EVT_FULFILL_V2_XDR_HEX: &str = "0000001000000001000000030000000567667ac242ba2de40000000d00000020eb8b5a7670d158aa89e1497ecac00e0c77e201aba4c4da41681625d501e6536d0000000300000001";

#[test]
fn test_fulfill_event_wire_format_v2() {
    use soroban_sdk::xdr::{Limits, WriteXdr};
    let t = setup();
    let id = t.client.request(&ctx(&t.env), &requester(&t));
    t.client.fulfill(&id, &e1_proof(&t.env));
    let evs = t.env.events().all().filter_by_contract(&t.client.address);
    let e = evs.events().last().unwrap().clone();
    let soroban_sdk::xdr::ContractEventBody::V0(body) = e.body;
    let bytes = body.data.to_xdr(Limits::none()).unwrap();
    let mut hex = std::string::String::new();
    for b in bytes {
        hex.push_str(&std::format!("{:02x}", b));
    }
    assert_eq!(hex, EVT_FULFILL_V2_XDR_HEX);
}

// ═══════════════════════════════════════════════════════════════════════════════
// FEE GOVERNANCE
// ═══════════════════════════════════════════════════════════════════════════════

const NEW_FEE: i128 = 5_000_000;

/// What a caller of a `try_*` client method (or an on-chain client) receives.
fn code(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

#[test]
fn test_fee_change_applies_only_to_later_requests() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let start = balance(&t, &r);

    // The change is proposed one timelock before the moment of the requests.
    let now = t.env.ledger().timestamp();
    t.env.ledger().set_timestamp(now - MIN_ADMIN_TIMELOCK_SECS);
    t.client.propose_fee_change(&NEW_FEE);
    assert_eq!(
        t.client.fee().1,
        FEE,
        "a proposal changes nothing until executed"
    );
    let pending = t.client.pending_fee_change().unwrap();
    assert_eq!(pending.new_fee_amount, NEW_FEE);
    assert_eq!(pending.execute_after, now);
    // One second early is too early.
    t.env.ledger().set_timestamp(now - 1);
    assert!(t.client.try_execute_fee_change().is_err());
    t.env.ledger().set_timestamp(now);

    // Request #1 is made at the old fee, just before the change executes.
    let id1 = t.client.request(&ctx(&t.env), &r);
    assert_eq!(t.client.request_fee(&id1), Some(FEE));
    t.client.execute_fee_change();
    assert_eq!(t.client.fee().1, NEW_FEE);
    assert!(t.client.pending_fee_change().is_none());

    // Request #2 pays the new fee.
    let id2 = t.client.request(&ctx(&t.env), &r);
    assert_eq!(t.client.request_fee(&id2), Some(NEW_FEE));
    assert_eq!(balance(&t, &r), start - FEE - NEW_FEE);
    assert_eq!(balance(&t, &t.client.address), FEE + NEW_FEE);

    // Request #1 still pays out exactly what it escrowed.
    t.client.fulfill(&id1, &e1_proof(&t.env));
    assert_eq!(balance(&t, &t.operator), FEE);
    assert_eq!(t.client.request_fee(&id1), None);

    // Request #2 is refunded exactly what it escrowed.
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id2);
    assert_eq!(balance(&t, &r), start - FEE);
    assert_eq!(balance(&t, &t.client.address), 0, "nothing is left behind");
}

/// A timelock is time, not a number of ledgers: however many ledgers close,
/// nothing is executable before the time has passed, and once it has passed
/// no number of ledgers is needed.
#[test]
fn test_timelocks_count_time_not_ledgers() {
    let t = setup_with_fee(FEE);
    let sig = pop(&t, 2, &E2_SK, &E2_PK);
    t.client.propose_key_rotation(
        &BytesN::from_array(&t.env, &E2_PK),
        &Address::generate(&t.env),
        &sig,
    );
    t.client.propose_fee_change(&NEW_FEE);
    t.client.propose_admin_transfer(&Address::generate(&t.env));

    // A fast network: a million ledgers close in one hour.
    advance_ledgers(&t.env, 1_000_000);
    t.env
        .ledger()
        .set_timestamp(t.env.ledger().timestamp() + 3_600);
    assert_eq!(
        t.client.try_execute_key_rotation(),
        Err(Ok(code(Error::TimelockNotElapsed)))
    );
    assert_eq!(
        t.client.try_execute_fee_change(),
        Err(Ok(code(Error::TimelockNotElapsed)))
    );
    assert_eq!(
        t.client.try_execute_admin_transfer(),
        Err(Ok(code(Error::TimelockNotElapsed)))
    );

    // A stalled network: the time passes while a single ledger closes.
    let seq = t.env.ledger().sequence();
    t.env
        .ledger()
        .set_timestamp(t.env.ledger().timestamp() + MIN_ADMIN_TIMELOCK_SECS);
    t.env.ledger().set_sequence_number(seq + 1);
    t.client.execute_key_rotation();
    t.client.execute_fee_change();
    t.client.execute_admin_transfer();
    assert_eq!(t.client.current_epoch_id(), 2);
    assert_eq!(t.client.fee().1, NEW_FEE);
}

#[test]
fn test_fee_change_cannot_touch_an_open_request_even_when_lowered_to_zero() {
    let t = setup_with_fee(FEE);
    let r = funded_requester(&t);
    let start = balance(&t, &r);
    let id = t.client.request(&ctx(&t.env), &r);
    t.client.propose_fee_change(&0);
    advance_time(&t.env, MIN_ADMIN_TIMELOCK_SECS);
    t.client.execute_fee_change();
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    t.client.timeout_refund(&id);
    assert_eq!(balance(&t, &r), start, "the full old fee comes back");
}

#[test]
fn test_fee_change_rules() {
    let t = setup_with_fee(FEE);
    assert_eq!(t.client.max_fee(), MAX_FEE);
    // Never above the cap fixed at construction, never negative.
    assert_eq!(
        t.client.try_propose_fee_change(&(MAX_FEE + 1)),
        Err(Ok(code(Error::FeeOutOfRange)))
    );
    assert_eq!(
        t.client.try_propose_fee_change(&-1),
        Err(Ok(code(Error::FeeOutOfRange)))
    );
    assert_eq!(
        t.client.try_execute_fee_change(),
        Err(Ok(code(Error::NoPendingFeeChange)))
    );
    t.client.propose_fee_change(&MAX_FEE);
    assert_eq!(
        t.client.try_propose_fee_change(&NEW_FEE),
        Err(Ok(code(Error::FeeChangePending)))
    );
    // Not before the timelock.
    advance_time(&t.env, MIN_ADMIN_TIMELOCK_SECS - 1);
    assert_eq!(
        t.client.try_execute_fee_change(),
        Err(Ok(code(Error::TimelockNotElapsed)))
    );
    // Cancel leaves the fee unchanged and allows a new proposal.
    t.client.cancel_fee_change();
    assert_eq!(t.client.fee().1, FEE);
    assert!(t.client.pending_fee_change().is_none());
    t.client.propose_fee_change(&NEW_FEE);
}

#[test]
#[should_panic(expected = "Error(Contract, #1011)")] // RoundOffsetAboveMaximum
fn test_init_rejects_round_offset_above_max() {
    try_construct(
        false,
        E1_PK,
        FIX_DRAND_PK,
        crate::MAX_ROUND_OFFSET + 1,
        ROT,
        ADM,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1012)")] // TimelockAboveMaximum
fn test_init_rejects_rotation_timelock_above_max() {
    try_construct(
        false,
        E1_PK,
        FIX_DRAND_PK,
        OFFSET,
        crate::MAX_TIMELOCK_SECS + 1,
        ADM,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #1012)")] // TimelockAboveMaximum
fn test_init_rejects_admin_timelock_above_max() {
    try_construct(
        false,
        E1_PK,
        FIX_DRAND_PK,
        OFFSET,
        ROT,
        crate::MAX_TIMELOCK_SECS + 1,
    );
}

/// `try_construct` runs at ledger time 0, which is before the drand genesis:
/// with otherwise valid arguments the constructor must refuse.
#[test]
#[should_panic(expected = "Error(Contract, #1013)")] // InvalidDrandGenesis
fn test_init_rejects_drand_genesis_in_the_future() {
    try_construct(false, E1_PK, FIX_DRAND_PK, OFFSET, ROT, ADM);
}

#[test]
#[should_panic(expected = "Error(Contract, #1006)")] // FeeOutOfRange
fn test_init_rejects_fee_above_max() {
    setup_with_fee(MAX_FEE + 1);
}

// ═══════════════════════════════════════════════════════════════════════════════
// TYPED ERRORS
// ═══════════════════════════════════════════════════════════════════════════════

/// The numbers are the on-chain interface (`Error(Contract, #N)`): the SDKs and
/// the worker decode them. The contract is immutable, so they can never change.
#[test]
fn test_error_codes_are_stable() {
    let expected: [(Error, u32); 52] = [
        (Error::NotAdmin, 1001),
        (Error::AdminIsOperator, 1002),
        (Error::TimelockBelowMinimum, 1003),
        (Error::InvalidDrandPeriod, 1004),
        (Error::RoundOffsetBelowMinimum, 1005),
        (Error::FeeOutOfRange, 1006),
        (Error::KeyIsInfinity, 1007),
        (Error::KeyIsGenerator, 1008),
        (Error::KeyNotInSubgroup, 1009),
        (Error::OracleKeyEqualsDrandKey, 1010),
        (Error::RoundOffsetAboveMaximum, 1011),
        (Error::TimelockAboveMaximum, 1012),
        (Error::InvalidDrandGenesis, 1013),
        (Error::CallbackFnNotOnVrf, 1020),
        (Error::CallbackNotRequester, 1021),
        (Error::ContextTooLong, 1022),
        (Error::EpochNotActive, 1023),
        (Error::CallbackNotContract, 1024),
        (Error::RequestNotFound, 1030),
        (Error::AlreadyFulfilled, 1031),
        (Error::AlreadyRefunded, 1032),
        (Error::NotFulfilled, 1033),
        (Error::EpochRevoked, 1040),
        (Error::RoundMismatch, 1041),
        (Error::FulfillmentWindowClosed, 1042),
        (Error::DrandSignatureInvalid, 1043),
        (Error::AlphaMismatch, 1044),
        (Error::VrfProofInvalid, 1045),
        (Error::BetaMismatch, 1046),
        (Error::NoPendingCallback, 1050),
        (Error::ProofNotFound, 1051),
        (Error::CallbackNotDelivered, 1052),
        (Error::NotRequesterOrOperator, 1053),
        (Error::ContextRemoved, 1054),
        (Error::TimeoutNotReached, 1060),
        (Error::EpochNotRevoked, 1061),
        (Error::RotationPending, 1070),
        (Error::NoPendingRotation, 1071),
        (Error::TimelockNotElapsed, 1072),
        (Error::PopInvalid, 1073),
        (Error::EpochNotFound, 1074),
        (Error::EpochAlreadyRevoked, 1075),
        (Error::AdminTransferPending, 1076),
        (Error::NoPendingAdminTransfer, 1077),
        (Error::FeeChangePending, 1078),
        (Error::NoPendingFeeChange, 1079),
        (Error::MaxIsZero, 1090),
        (Error::DomainTooLong, 1091),
        (Error::DerivationFailed, 1092),
        (Error::InternalState, 1100),
        (Error::Overflow, 1101),
        (Error::TimeoutNotReached, 1060),
    ];
    for (e, n) in expected {
        assert_eq!(e as u32, n);
    }
}

#[test]
fn test_callers_get_the_precise_reason() {
    let t = setup();
    let r = requester(&t);
    assert_eq!(
        t.client.try_fulfill(&999, &e1_proof(&t.env)),
        Err(Ok(code(Error::RequestNotFound)))
    );
    // An id that was never requested is "not found", not "not fulfilled yet".
    assert_eq!(
        t.client.try_get_beta(&999),
        Err(Ok(code(Error::RequestNotFound)))
    );
    assert_eq!(
        t.client.try_get_proof(&999),
        Err(Ok(code(Error::RequestNotFound)))
    );
    assert_eq!(
        t.client.try_get_context(&999),
        Err(Ok(code(Error::RequestNotFound)))
    );
    assert_eq!(
        t.client.try_deliver(&999),
        Err(Ok(code(Error::RequestNotFound)))
    );
    let id = t.client.request(&ctx(&t.env), &r);
    assert_eq!(
        t.client.try_timeout_refund(&id),
        Err(Ok(code(Error::TimeoutNotReached)))
    );
    assert_eq!(
        t.client.try_deliver(&id),
        Err(Ok(code(Error::NotFulfilled)))
    );
    assert_eq!(
        t.client.try_get_proof(&id),
        Err(Ok(code(Error::NotFulfilled)))
    );
    assert_eq!(
        t.client.try_get_beta(&id),
        Err(Ok(code(Error::NotFulfilled)))
    );
    t.client.fulfill(&id, &e1_proof(&t.env));
    assert_eq!(
        t.client.try_deliver(&id),
        Err(Ok(code(Error::NoPendingCallback)))
    );
    assert_eq!(
        t.client.try_timeout_refund(&id),
        Err(Ok(code(Error::AlreadyFulfilled)))
    );
    // Still the precise reason after the proof and context were cleaned up.
    t.client.cleanup_proof(&id, &r);
    assert_eq!(
        t.client.try_fulfill(&id, &e1_proof(&t.env)),
        Err(Ok(code(Error::AlreadyFulfilled)))
    );
    assert_eq!(
        t.client.try_get_proof(&id),
        Err(Ok(code(Error::ProofNotFound)))
    );
    assert_eq!(
        t.client.try_get_context(&id),
        Err(Ok(code(Error::ContextRemoved)))
    );
    // The result itself survives the cleanup.
    assert_eq!(t.client.get_beta(&id), BytesN::from_array(&t.env, &E1_BETA));
}

#[test]
fn test_late_fulfill_reports_window_closed_and_refund_reports_already_refunded() {
    let t = setup();
    let r = requester(&t);
    let id = t.client.request(&ctx(&t.env), &r);
    t.env
        .ledger()
        .set_timestamp(ts_of_round(ROUND + TIMEOUT_ROUNDS + 1));
    assert_eq!(
        t.client.try_fulfill(&id, &e1_proof(&t.env)),
        Err(Ok(code(Error::FulfillmentWindowClosed)))
    );
    t.client.timeout_refund(&id);
    assert_eq!(
        t.client.try_timeout_refund(&id),
        Err(Ok(code(Error::AlreadyRefunded)))
    );
    assert_eq!(
        t.client.try_fulfill(&id, &e1_proof(&t.env)),
        Err(Ok(code(Error::AlreadyRefunded)))
    );
    // A refunded request has no result, and says so.
    assert_eq!(
        t.client.try_get_beta(&id),
        Err(Ok(code(Error::AlreadyRefunded)))
    );
    assert_eq!(
        t.client.try_deliver(&id),
        Err(Ok(code(Error::AlreadyRefunded)))
    );
}
