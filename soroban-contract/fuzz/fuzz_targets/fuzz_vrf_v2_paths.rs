#![no_main]
//! Stateful fuzzing of the V2 paths the other targets cannot reach, because
//! they never hold a valid proof: a successful `fulfill()`, `deliver()`, key
//! rotation, epoch revocation, both refunds, fee changes, admin transfers and
//! the three `cancel_*` calls (finding I-5 in docs/SECURITY_REVIEW_2026-12.md).
//!
//! The input is a list of (action, parameter) byte pairs. Every action is run
//! on the contract and on a small model of it. The model decides whether the
//! call must succeed, so the target catches both a call that should have been
//! refused and a valid call that failed. After every action the token balances,
//! the request markers and the governance state must match the model.
//!
//! Proofs are real: the BLS secret keys here are the public test scalars 2, 3
//! and 5 of `testkeys`.

use libfuzzer_sys::fuzz_target;
use soroban_sdk::{
    crypto::bls12_381::{Bls12381Fr, Bls12381G1Affine},
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, Symbol,
};
use soroban_vrf_oracle::testkeys::{TEST_G2_TIMES_2, TEST_G2_TIMES_3, TEST_G2_TIMES_5};
use soroban_vrf_oracle::{
    pop_message, BlsVrfProof, EpochStatus, VRFOracleContract, VRFOracleContractClient,
    ALPHA_DOMAIN, EXPIRY_ROUNDS, MIN_ADMIN_TIMELOCK_SECS, MIN_ROTATION_TIMELOCK_SECS,
    TIMEOUT_ROUNDS,
};
use std::{collections::BTreeMap, vec::Vec};

// Private constants of the contract, repeated so that fuzzing needs no change to
// its source. If one of them drifts, every valid proof is refused and the
// target fails at once.
const DRAND_DST: &[u8] = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
const VRF_DST: &[u8] = b"SOROBAN_VRF_BLS12381G1_XMD:SHA-256_SSWU_RO_";
const POP_BLS_DST: &[u8] = b"SOROBAN_VRF_POP_BLS12381G1_XMD:SHA-256_SSWU_RO_";
const BETA_DOMAIN: &[u8] = b"VREP_BETA_V1";

const GENESIS: u64 = 1_000_000;
const PERIOD: u32 = 3;
const ROUND_OFFSET: u32 = 4;
const START_FEE: i128 = 3_000_000;
const MAX_FEE: i128 = 20_000_000;
const MINTED: i128 = 1_000_000_000_000;
const DRAND_SK: u8 = 3;
/// Keeps one input fast: a valid proof costs several pairings.
const MAX_ACTIONS: usize = 32;

mod consumer {
    use soroban_sdk::{contract, contractimpl, symbol_short, BytesN, Env};

    /// A consumer whose callback can be made to fail.
    #[contract]
    pub struct Consumer;

    #[contractimpl]
    impl Consumer {
        pub fn set_failing(env: Env, failing: bool) {
            env.storage()
                .instance()
                .set(&symbol_short!("failing"), &failing);
        }

        pub fn on_vrf(env: Env, id: u64, beta: BytesN<32>, _alpha: BytesN<32>) {
            let failing: Option<bool> = env.storage().instance().get(&symbol_short!("failing"));
            if failing == Some(true) {
                panic!("consumer failure");
            }
            // A second delivery of the same id is a bug in the VRF contract.
            assert!(!env.storage().instance().has(&id));
            env.storage().instance().set(&id, &beta);
        }

        pub fn received(env: Env, id: u64) -> Option<BytesN<32>> {
            env.storage().instance().get(&id)
        }
    }
}
use consumer::{Consumer, ConsumerClient};

#[derive(Clone, Copy, PartialEq, Debug)]
enum State {
    Open,
    Fulfilled,
    Refunded,
}

struct Request {
    id: u64,
    context: Vec<u8>,
    epoch: u32,
    round: u64,
    fee: i128,
    callback_pending: bool,
    callback_delivered: bool,
    beta: Option<[u8; 32]>,
    state: State,
}

struct Epoch {
    sk: u8,
    operator: Address,
    revoked: bool,
    earned: i128,
}

struct Model {
    requests: Vec<Request>,
    epochs: BTreeMap<u32, Epoch>,
    active_epoch: u32,
    epoch_counter: u32,
    fee: i128,
    admin: Address,
    consumer_failing: bool,
    /// (new epoch id, secret key, operator, earliest execution)
    pending_rotation: Option<(u32, u8, Address, u64)>,
    pending_fee: Option<(i128, u64)>,
    pending_admin: Option<(Address, u64)>,
}

fn public_key(sk: u8) -> &'static [u8; 192] {
    match sk {
        2 => &TEST_G2_TIMES_2,
        3 => &TEST_G2_TIMES_3,
        5 => &TEST_G2_TIMES_5,
        _ => unreachable!(),
    }
}

/// `sk * H(msg)`: a BLS signature on G1.
fn sign(env: &Env, msg: &Bytes, dst: &[u8], sk: u8) -> BytesN<96> {
    let mut scalar = [0u8; 32];
    scalar[31] = sk;
    let bls = env.crypto().bls12_381();
    let point: Bls12381G1Affine = bls.hash_to_g1(msg, &Bytes::from_slice(env, dst));
    bls.g1_mul(
        &point,
        &Bls12381Fr::from_bytes(BytesN::from_array(env, &scalar)),
    )
    .to_bytes()
}

fn sha256(env: &Env, data: &Bytes) -> [u8; 32] {
    env.crypto().sha256(data).to_array()
}

fn prove(env: &Env, contract: &Address, req: &Request, round: u64, sk: u8) -> BlsVrfProof {
    let round_hash = sha256(env, &Bytes::from_slice(env, &round.to_be_bytes()));
    let drand_signature = sign(
        env,
        &Bytes::from_slice(env, &round_hash),
        DRAND_DST,
        DRAND_SK,
    );

    let mut input = Bytes::from_slice(env, ALPHA_DOMAIN);
    input.append(&contract.clone().to_xdr(env));
    input.append(&Bytes::from_slice(env, &req.id.to_be_bytes()));
    input.append(&Bytes::from_slice(env, &req.context));
    input.append(&Bytes::from_slice(env, &round.to_be_bytes()));
    let randomness = sha256(env, &Bytes::from_slice(env, &drand_signature.to_array()));
    input.append(&Bytes::from_slice(env, &randomness));
    input.append(&Bytes::from_slice(env, &req.epoch.to_be_bytes()));
    let alpha = sha256(env, &input);

    let gamma = sign(env, &Bytes::from_slice(env, &alpha), VRF_DST, sk);
    let mut beta_input = Bytes::from_slice(env, BETA_DOMAIN);
    beta_input.append(&Bytes::from_slice(env, &gamma.to_array()));
    let beta = sha256(env, &beta_input);

    BlsVrfProof {
        alpha_seed: BytesN::from_array(env, &alpha),
        gamma_point: gamma,
        beta_output: BytesN::from_array(env, &beta),
        drand_round: round,
        drand_signature,
    }
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 2 {
        return;
    }

    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(GENESIS);

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let vrf = env.register(
        VRFOracleContract,
        (
            &admin,
            &BytesN::from_array(&env, public_key(2)),
            &operator,
            &BytesN::from_array(&env, public_key(DRAND_SK)),
            &GENESIS,
            &PERIOD,
            &ROUND_OFFSET,
            &token,
            &START_FEE,
            &MIN_ROTATION_TIMELOCK_SECS,
            &MIN_ADMIN_TIMELOCK_SECS,
            &MAX_FEE,
        ),
    );
    let client = VRFOracleContractClient::new(&env, &vrf);
    let requester = env.register(Consumer, ());
    let consumer = ConsumerClient::new(&env, &requester);
    StellarAssetClient::new(&env, &token).mint(&requester, &MINTED);
    let balances = TokenClient::new(&env, &token);

    let mut m = Model {
        requests: Vec::new(),
        epochs: BTreeMap::from([(
            1,
            Epoch {
                sk: 2,
                operator,
                revoked: false,
                earned: 0,
            },
        )]),
        active_epoch: 1,
        epoch_counter: 1,
        fee: START_FEE,
        admin,
        consumer_failing: false,
        pending_rotation: None,
        pending_fee: None,
        pending_admin: None,
    };

    for pair in data.chunks_exact(2).take(MAX_ACTIONS) {
        let (action, param) = (pair[0] % 18, pair[1]);
        // The host meters everything in one budget; only single calls matter here.
        env.cost_estimate().budget().reset_unlimited();
        let now = env.ledger().timestamp();
        let round_now = (now - GENESIS) / PERIOD as u64 + 1;
        let pick = |n: usize, p: u8| (p as usize) % n;

        match action {
            // request / request_with_callback
            0 | 1 => {
                let context = std::vec![param; (param % 33) as usize];
                let ctx = Bytes::from_slice(&env, &context);
                let with_callback = action == 1;
                let res = if with_callback {
                    client
                        .try_request_with_callback(
                            &ctx,
                            &requester,
                            &requester,
                            &Symbol::new(&env, "on_vrf"),
                        )
                        .ok()
                } else {
                    client.try_request(&ctx, &requester).ok()
                };
                let allowed = !m.epochs[&m.active_epoch].revoked;
                assert_eq!(res.is_some(), allowed, "request");
                if let Some(id) = res {
                    let id = id.unwrap();
                    assert!(m.requests.iter().all(|r| r.id != id), "request id reused");
                    let round = round_now + ROUND_OFFSET as u64;
                    assert_eq!(client.request_round(&id), round);
                    assert_eq!(client.request_epoch(&id), m.active_epoch);
                    m.requests.push(Request {
                        id,
                        context,
                        epoch: m.active_epoch,
                        round,
                        fee: m.fee,
                        callback_pending: with_callback,
                        callback_delivered: false,
                        beta: None,
                        state: State::Open,
                    });
                }
            }
            // fulfill with a valid proof
            2 if !m.requests.is_empty() => {
                let i = pick(m.requests.len(), param);
                let r = &mut m.requests[i];
                let epoch = m.epochs.get_mut(&r.epoch).unwrap();
                let proof = prove(&env, &vrf, r, r.round, epoch.sk);
                let allowed = r.state == State::Open
                    && !epoch.revoked
                    && round_now <= r.round + TIMEOUT_ROUNDS;
                let ok = client.try_fulfill(&r.id, &proof).is_ok();
                assert_eq!(ok, allowed, "fulfill with a valid proof");
                if ok {
                    r.state = State::Fulfilled;
                    r.beta = Some(proof.beta_output.to_array());
                    epoch.earned += r.fee;
                }
            }
            // fulfill with a proof that is wrong in exactly one way
            3 if !m.requests.is_empty() => {
                let r = &m.requests[pick(m.requests.len(), param >> 2)];
                let sk = m.epochs[&r.epoch].sk;
                let proof = match param % 4 {
                    0 => prove(&env, &vrf, r, r.round, if sk == 2 { 5 } else { 2 }),
                    1 => prove(&env, &vrf, r, r.round + 1, sk),
                    2 => {
                        let mut p = prove(&env, &vrf, r, r.round, sk);
                        let mut beta = p.beta_output.to_array();
                        beta[31] ^= 1;
                        p.beta_output = BytesN::from_array(&env, &beta);
                        p
                    }
                    _ => {
                        let mut p = prove(&env, &vrf, r, r.round, sk);
                        p.drand_signature = p.gamma_point.clone();
                        p
                    }
                };
                assert!(
                    client.try_fulfill(&r.id, &proof).is_err(),
                    "invalid proof accepted"
                );
            }
            // deliver
            4 if !m.requests.is_empty() => {
                let i = pick(m.requests.len(), param);
                let r = &mut m.requests[i];
                let allowed =
                    r.state == State::Fulfilled && r.callback_pending && !m.consumer_failing;
                let ok = client.try_deliver(&r.id).is_ok();
                assert_eq!(ok, allowed, "deliver");
                if ok {
                    r.callback_pending = false;
                    r.callback_delivered = true;
                }
            }
            5 => {
                m.consumer_failing = param & 1 == 1;
                consumer.set_failing(&m.consumer_failing);
            }
            6 if !m.requests.is_empty() => {
                let i = pick(m.requests.len(), param);
                let r = &mut m.requests[i];
                let allowed = r.state == State::Open && round_now > r.round + TIMEOUT_ROUNDS;
                let ok = client.try_timeout_refund(&r.id).is_ok();
                assert_eq!(ok, allowed, "timeout_refund");
                if ok {
                    r.state = State::Refunded;
                    r.callback_pending = false;
                }
            }
            7 if !m.requests.is_empty() => {
                let i = pick(m.requests.len(), param);
                let r = &mut m.requests[i];
                let allowed = r.state == State::Open && m.epochs[&r.epoch].revoked;
                let ok = client.try_emergency_refund(&r.id).is_ok();
                assert_eq!(ok, allowed, "emergency_refund");
                if ok {
                    r.state = State::Refunded;
                    r.callback_pending = false;
                }
            }
            // propose_key_rotation, with a wrong proof of possession 1 time in 4
            8 => {
                let sk = if param & 1 == 1 { 5 } else { 2 };
                let pop_valid = param % 8 < 6;
                let new_id = m.epoch_counter + 1;
                let pk = BytesN::from_array(&env, public_key(sk));
                let msg = env.as_contract(&vrf, || pop_message(&env, new_id, &pk));
                let pop = sign(&env, &msg, POP_BLS_DST, if pop_valid { sk } else { 3 });
                let operator = Address::generate(&env);
                let allowed = m.pending_rotation.is_none() && pop_valid;
                let ok = client
                    .try_propose_key_rotation(&pk, &operator, &pop)
                    .is_ok();
                assert_eq!(ok, allowed, "propose_key_rotation");
                if ok {
                    m.epoch_counter = new_id;
                    m.pending_rotation =
                        Some((new_id, sk, operator, now + MIN_ROTATION_TIMELOCK_SECS));
                }
            }
            9 => {
                let allowed = matches!(&m.pending_rotation, Some(p) if now >= p.3);
                let ok = client.try_execute_key_rotation().is_ok();
                assert_eq!(ok, allowed, "execute_key_rotation");
                if ok {
                    let (id, sk, operator, _) = m.pending_rotation.take().unwrap();
                    m.epochs.insert(
                        id,
                        Epoch {
                            sk,
                            operator,
                            revoked: false,
                            earned: 0,
                        },
                    );
                    m.active_epoch = id;
                }
            }
            10 => {
                let ok = client.try_cancel_key_rotation().is_ok();
                assert_eq!(ok, m.pending_rotation.is_some(), "cancel_key_rotation");
                m.pending_rotation = None;
            }
            11 => {
                let id = param as u32 % (m.epoch_counter + 2); // unknown ids too
                let allowed = matches!(m.epochs.get(&id), Some(e) if !e.revoked);
                let ok = client.try_revoke_epoch(&id).is_ok();
                assert_eq!(ok, allowed, "revoke_epoch");
                if ok {
                    m.epochs.get_mut(&id).unwrap().revoked = true;
                }
            }
            12 => {
                // -800,000 to 24,700,000 stroops: below zero and above the maximum too
                let new_fee = (param as i128 - 8) * 100_000;
                let allowed = m.pending_fee.is_none() && (0..=MAX_FEE).contains(&new_fee);
                let ok = client.try_propose_fee_change(&new_fee).is_ok();
                assert_eq!(ok, allowed, "propose_fee_change");
                if ok {
                    m.pending_fee = Some((new_fee, now + MIN_ADMIN_TIMELOCK_SECS));
                }
            }
            13 => {
                let allowed = matches!(m.pending_fee, Some((_, after)) if now >= after);
                let ok = client.try_execute_fee_change().is_ok();
                assert_eq!(ok, allowed, "execute_fee_change");
                if ok {
                    m.fee = m.pending_fee.take().unwrap().0;
                }
            }
            14 => {
                let ok = client.try_cancel_fee_change().is_ok();
                assert_eq!(ok, m.pending_fee.is_some(), "cancel_fee_change");
                m.pending_fee = None;
            }
            // advance time, landing on and around every deadline
            15 => {
                let secs = match param % 8 {
                    0 => PERIOD as u64,
                    1 => PERIOD as u64 * ROUND_OFFSET as u64,
                    2 => PERIOD as u64 * TIMEOUT_ROUNDS,
                    3 => PERIOD as u64 * (TIMEOUT_ROUNDS + ROUND_OFFSET as u64 + 1),
                    4 => MIN_ROTATION_TIMELOCK_SECS,
                    5 => MIN_ADMIN_TIMELOCK_SECS,
                    6 => MIN_ROTATION_TIMELOCK_SECS - 1,
                    _ => PERIOD as u64 * (EXPIRY_ROUNDS + 10),
                };
                env.ledger().set_timestamp(now + secs);
            }
            // admin transfer: propose, execute, cancel
            16 => match param % 3 {
                0 => {
                    let new_admin = Address::generate(&env);
                    let ok = client.try_propose_admin_transfer(&new_admin).is_ok();
                    assert_eq!(ok, m.pending_admin.is_none(), "propose_admin_transfer");
                    if ok {
                        m.pending_admin = Some((new_admin, now + MIN_ADMIN_TIMELOCK_SECS));
                    }
                }
                1 => {
                    let allowed = matches!(&m.pending_admin, Some((_, after)) if now >= *after);
                    let ok = client.try_execute_admin_transfer().is_ok();
                    assert_eq!(ok, allowed, "execute_admin_transfer");
                    if ok {
                        m.admin = m.pending_admin.take().unwrap().0;
                    }
                }
                _ => {
                    let ok = client.try_cancel_admin_transfer().is_ok();
                    assert_eq!(ok, m.pending_admin.is_some(), "cancel_admin_transfer");
                    m.pending_admin = None;
                }
            },
            // cleanup_proof: never before a registered callback was delivered
            17 if !m.requests.is_empty() => {
                let r = &m.requests[pick(m.requests.len(), param)];
                let allowed = r.state == State::Fulfilled && !r.callback_pending;
                let ok = client.try_cleanup_proof(&r.id, &requester).is_ok();
                assert_eq!(ok, allowed, "cleanup_proof");
            }
            _ => continue, // needs a request and there is none yet
        }

        check(&env, &client, &consumer, &balances, &requester, &m);
    }
});

/// Everything the contract reports must match the model.
fn check(
    env: &Env,
    client: &VRFOracleContractClient,
    consumer: &ConsumerClient,
    balances: &TokenClient,
    requester: &Address,
    m: &Model,
) {
    env.cost_estimate().budget().reset_unlimited();

    // Escrow: exactly the fees of the open requests, each at the fee it paid.
    let mut escrow = 0i128;
    for r in &m.requests {
        assert_eq!(client.is_fulfilled(&r.id), r.state == State::Fulfilled);
        assert_eq!(client.is_refunded(&r.id), r.state == State::Refunded);
        assert_eq!(client.callback_of(&r.id).is_some(), r.callback_pending);
        let open = r.state == State::Open;
        assert_eq!(client.request_fee(&r.id), open.then_some(r.fee));
        if open {
            escrow += r.fee;
        }
        // A result never changes, and the consumer gets it once, unmodified.
        if let Some(beta) = r.beta {
            assert_eq!(client.get_beta(&r.id).to_array(), beta);
        }
        let received = consumer.received(&r.id).map(|b| b.to_array());
        assert_eq!(received, r.beta.filter(|_| r.callback_delivered));
    }
    assert_eq!(balances.balance(&client.address), escrow, "escrow");
    let mut paid_out = 0i128;
    for (id, e) in &m.epochs {
        assert_eq!(balances.balance(&e.operator), e.earned, "operator balance");
        paid_out += e.earned;
        let expected = if e.revoked {
            EpochStatus::Revoked
        } else if *id == m.active_epoch {
            EpochStatus::Active
        } else {
            EpochStatus::Superseded
        };
        assert!(client.epoch_status(id) == expected, "epoch status");
    }
    assert_eq!(
        balances.balance(requester),
        MINTED - escrow - paid_out,
        "requester balance"
    );

    assert_eq!(client.fee().1, m.fee);
    assert_eq!(client.max_fee(), MAX_FEE);
    assert_eq!(client.current_epoch_id(), m.active_epoch);
    assert_eq!(client.admin(), m.admin);
    assert_eq!(
        client.pending_rotation().is_some(),
        m.pending_rotation.is_some()
    );
    assert_eq!(
        client.pending_fee_change().is_some(),
        m.pending_fee.is_some()
    );
    assert_eq!(
        client.pending_admin_transfer().is_some(),
        m.pending_admin.is_some()
    );
}
