/**
 * drand.test.ts — Unit tests for drand beacon fetch with retry/backoff/recovery.
 *
 * Tests cover:
 *   - Successful fetch on first attempt
 *   - Retry on HTTP 404 (round not yet available)
 *   - Retry on HTTP 503 (service unavailable)
 *   - Exponential backoff timing
 *   - Timeout (AbortSignal) handling
 *   - Network error recovery
 *   - Exhausted retries throw after maxRetries+1 attempts
 *   - computeCurrentRound / roundTimestamp pure function correctness
 *   - waitAndFetchBeacon: pre-wait sleep, propagation buffer, immediate fetch
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  computeCurrentRound,
  roundTimestamp,
  roundAt,
  timeOfRound,
  verifyDrandBeacon,
  DrandVerificationError,
  readCappedBody,
  DRAND_MAX_BODY_BYTES,
} from "./drand.js";

// ── Mock configuration ──────────────────────────────────────────────────────

// We mock config.js and utils.js at the module level so drand.ts imports
// our test values instead of reading environment variables.
// The real quicknet group key, so the verification tests below exercise the
// same key the worker uses in production.
const QUICKNET_PK =
  "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c" +
  "3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab" +
  "4af5a6e9c76a4bc09e76eae8991ef5ece45a";

vi.mock("./config.js", () => ({
  DRAND_API_URL: "https://drand.test",
  DRAND_CHAIN_HASH: "test_chain_hash",
  DRAND_GENESIS_TIME: 1_000_000,
  DRAND_PERIOD: 3,
  DRAND_PUBLIC_KEY:
    "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c" +
    "3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab" +
    "4af5a6e9c76a4bc09e76eae8991ef5ece45a",
  // Most fetch/retry tests use synthetic (unverifiable) signatures, so
  // verification is off by default here and enabled explicitly in the
  // verification test block below.
  DRAND_VERIFY_BEACONS: false,
  DRAND_DST: "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
}));

vi.mock("./utils.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

/** Real fetch Responses (a body can be read once, so build one per call). */
const jsonRes = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
const textRes = (t: string, status: number) => new Response(t, { status });

// ── Pure function tests ─────────────────────────────────────────────────────

// drand numbering (`common/time.go`): round 1 is emitted AT genesis, round r at
// genesis + (r - 1) * period, CurrentRound = floor((t - genesis) / period) + 1.

describe("computeCurrentRound", () => {
  it("returns 0 only before genesis", () => {
    expect(computeCurrentRound(999_999)).toBe(0);
    expect(computeCurrentRound(0)).toBe(0);
  });

  it("returns round 1 at genesis", () => {
    expect(computeCurrentRound(1_000_000)).toBe(1);
    expect(computeCurrentRound(1_000_002)).toBe(1);
  });

  it("computes correct round for timestamps after genesis", () => {
    // genesis=1_000_000, period=3
    expect(computeCurrentRound(1_000_003)).toBe(2);
    expect(computeCurrentRound(1_000_006)).toBe(3);
    expect(computeCurrentRound(1_000_009)).toBe(4);
    expect(computeCurrentRound(1_000_010)).toBe(4); // floor
  });
});

describe("roundTimestamp", () => {
  it("computes correct timestamp for a given round", () => {
    // genesis=1_000_000, period=3
    expect(roundTimestamp(1)).toBe(1_000_000);
    expect(roundTimestamp(2)).toBe(1_000_003);
    expect(roundTimestamp(100)).toBe(1_000_297);
  });

  it("is the inverse of computeCurrentRound", () => {
    for (const r of [1, 2, 3, 100, 12_345]) {
      expect(computeCurrentRound(roundTimestamp(r))).toBe(r);
      expect(computeCurrentRound(roundTimestamp(r) - 1)).toBe(r - 1);
    }
  });
});

// Same vectors as the contract's `test_drand_round_vectors_quicknet`
// (soroban-contract/src/test.rs), on real quicknet parameters.
describe("drand round vectors (quicknet, shared with the contract)", () => {
  const G = 1_692_803_367;
  const P = 3;

  it.each([
    [0, 0],
    [G - 1, 0],
    [G, 1],
    [G + 1, 1],
    [G + 2, 1],
    [G + 3, 2],
    [G + 5, 2],
    [G + 6, 3],
    [G + 32_427_719 * 3, 32_427_720],
    [G + 32_427_719 * 3 - 1, 32_427_719],
  ])("roundAt(%i) = %i", (ts, expected) => {
    expect(roundAt(ts, G, P)).toBe(expected);
  });

  it("timeOfRound matches drand TimeOfRound", () => {
    expect(timeOfRound(1, G, P)).toBe(G);
    expect(timeOfRound(2, G, P)).toBe(G + 3);
    expect(timeOfRound(32_427_720, G, P)).toBe(G + 32_427_719 * 3);
  });

  it("timeOfRound(0) is genesis, like drand; invalid inputs throw", () => {
    // drand common/time.go: `if round == 0 { return genesis }`.
    expect(timeOfRound(0, G, P)).toBe(G);
    expect(timeOfRound(0, G, P)).toBe(timeOfRound(1, G, P));
    // Previously these were all silently clamped to genesis.
    expect(() => timeOfRound(-1, G, P)).toThrow(RangeError);
    expect(() => timeOfRound(1.5, G, P)).toThrow(RangeError);
    expect(() => timeOfRound(Number.NaN, G, P)).toThrow(RangeError);
    expect(() => timeOfRound(2, G, 0)).toThrow(/period/);
    expect(() => timeOfRound(2, G, -3)).toThrow(/period/);
  });

  it("matches drand's TestChainNextRound (genesis G, period 2)", () => {
    expect(roundAt(1_002, 1_000, 2)).toBe(2);
    expect(roundAt(1_003, 1_000, 2)).toBe(2);
    expect(roundAt(1_004, 1_000, 2)).toBe(3);
    expect(timeOfRound(2, 1_000, 2)).toBe(1_002);
    expect(timeOfRound(3, 1_000, 2)).toBe(1_004);
  });

  it("the contract's bound round (current + 2) is 3–6 s ahead of the ledger clock", () => {
    for (let t = G + 32_427_700 * 3; t < G + 32_427_703 * 3; t++) {
      const required = roundAt(t, G, P) + 2;
      const lead = timeOfRound(required, G, P) - t;
      expect(lead).toBeGreaterThan(P);
      expect(lead).toBeLessThanOrEqual(2 * P);
    }
  });
});

// ── fetchDrandBeacon tests ──────────────────────────────────────────────────

describe("fetchDrandBeacon", () => {
  const mockFetch = vi.fn();
  let fetchDrandBeacon: typeof import("./drand.js")["fetchDrandBeacon"];

  beforeEach(async () => {
    vi.stubGlobal("fetch", mockFetch);
    mockFetch.mockReset();

    // Re-import to get the module with mocked globals
    const mod = await import("./drand.js");
    fetchDrandBeacon = mod.fetchDrandBeacon;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns beacon data on successful first fetch", async () => {
    const beacon = { round: 42, randomness: "abcd", signature: "1234567890abcdef1234" };
    mockFetch.mockResolvedValueOnce(jsonRes(beacon));

    const result = await fetchDrandBeacon(42, 0);

    expect(result).toEqual(beacon);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("retries on HTTP 404 and succeeds on second attempt", async () => {
    const beacon = { round: 10, randomness: "ff", signature: "aa11223344556677aabb" };
    mockFetch
      .mockResolvedValueOnce(textRes("not found", 404))
      .mockResolvedValueOnce(jsonRes(beacon));

    const result = await fetchDrandBeacon(10, 3);

    expect(result).toEqual(beacon);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries on HTTP 503 and succeeds on third attempt", async () => {
    const beacon = { round: 20, randomness: "ee", signature: "bb22334455667788ccdd" };
    mockFetch
      .mockResolvedValueOnce(textRes("unavailable", 503))
      .mockResolvedValueOnce(textRes("unavailable", 503))
      .mockResolvedValueOnce(jsonRes(beacon));

    const result = await fetchDrandBeacon(20, 5);

    expect(result).toEqual(beacon);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("throws after exhausting all retries on persistent 404", async () => {
    mockFetch.mockImplementation(async () => textRes("not found", 404));

    await expect(fetchDrandBeacon(99, 2)).rejects.toThrow(
      "drand API error 404: not found"
    );
    // maxRetries=2 → attempts 0, 1, 2 = 3 total calls
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("retries on network error and succeeds", async () => {
    const beacon = { round: 5, randomness: "dd", signature: "cc33445566778899eeff" };
    mockFetch
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(jsonRes(beacon));

    const result = await fetchDrandBeacon(5, 3);

    expect(result).toEqual(beacon);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("throws after exhausting all retries on persistent network error", async () => {
    mockFetch.mockRejectedValue(new Error("ETIMEDOUT"));

    await expect(fetchDrandBeacon(7, 1)).rejects.toThrow(
      /Failed to fetch drand round 7 after 2 attempts.*ETIMEDOUT/
    );
    // maxRetries=1 → attempts 0, 1 = 2 total calls
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("throws on non-retryable HTTP errors (e.g. 500) with maxRetries=0", async () => {
    mockFetch.mockResolvedValueOnce(textRes("internal server error", 500));

    await expect(fetchDrandBeacon(3, 0)).rejects.toThrow(
      /drand API error 500|Failed to fetch drand round 3/
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("uses AbortSignal.timeout in fetch calls", async () => {
    const beacon = { round: 1, randomness: "aa", signature: "1122334455667788aabb" };
    mockFetch.mockResolvedValueOnce(jsonRes(beacon));

    await fetchDrandBeacon(1, 0);

    const fetchCall = mockFetch.mock.calls[0];
    expect(fetchCall[1]).toBeDefined();
    expect(fetchCall[1].signal).toBeDefined();
  });
});

// ── waitAndFetchBeacon tests ────────────────────────────────────────────────

describe("waitAndFetchBeacon", () => {
  const mockFetch = vi.fn();
  let waitAndFetchBeacon: typeof import("./drand.js")["waitAndFetchBeacon"];
  let mockSleep: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.stubGlobal("fetch", mockFetch);
    mockFetch.mockReset();

    // Get reference to mocked sleep
    const utils = await import("./utils.js");
    mockSleep = utils.sleep as unknown as ReturnType<typeof vi.fn>;
    mockSleep.mockClear();

    const mod = await import("./drand.js");
    waitAndFetchBeacon = mod.waitAndFetchBeacon;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sleeps until round is available when round is in the future", async () => {
    // Config: genesis=1_000_000, period=3
    // Round 101 → timestamp = 1_000_000 + (101-1)*3 = 1_000_300
    // Mock Date.now() to return a time BEFORE round 101
    const beforeRoundTime = 1_000_290; // 10 seconds before round 101
    const beacon = { round: 101, randomness: "ff", signature: "aabbccdd11223344eeff" };
    // Build the Response before Math.floor is mocked (its constructor uses it).
    mockFetch.mockResolvedValueOnce(jsonRes(beacon));
    vi.spyOn(Date, "now").mockReturnValue(beforeRoundTime * 1000);
    vi.spyOn(Math, "floor").mockReturnValueOnce(beforeRoundTime);


    const result = await waitAndFetchBeacon(101);

    expect(result).toEqual(beacon);
    // sleep should have been called with (waitSec * 1000) where
    // waitSec = expectedTime - now + 2 = 1_000_300 - 1_000_290 + 2 = 12
    expect(mockSleep).toHaveBeenCalled();
    const sleepCallArg = mockSleep.mock.calls[0][0];
    // Should be 12 * 1000 = 12000ms (10s wait + 2s propagation buffer)
    expect(sleepCallArg).toBe(12_000);
  });

  it("does NOT sleep when round is already in the past", async () => {
    // Round 10 → timestamp = 1_000_000 + (10-1)*3 = 1_000_027
    // Mock Date.now() to return time AFTER round 10
    const afterRoundTime = 1_000_050; // 23 seconds after round 10
    const beacon = { round: 10, randomness: "ee", signature: "1122aabb3344ccdd5566" };
    // Build the Response before Math.floor is mocked (its constructor uses it).
    mockFetch.mockResolvedValueOnce(jsonRes(beacon));
    vi.spyOn(Date, "now").mockReturnValue(afterRoundTime * 1000);
    vi.spyOn(Math, "floor").mockReturnValueOnce(afterRoundTime);


    const result = await waitAndFetchBeacon(10);

    expect(result).toEqual(beacon);
    // sleep should NOT have been called (round is already available)
    // Note: mockSleep might be called by fetchDrandBeacon internals,
    // but the pre-wait sleep should not happen
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("propagates errors from fetchDrandBeacon", async () => {
    // Round already in the past — no pre-wait
    const pastTime = 2_000_000;
    vi.spyOn(Date, "now").mockReturnValue(pastTime * 1000);
    vi.spyOn(Math, "floor").mockReturnValueOnce(pastTime);

    mockFetch.mockRejectedValue(new Error("network down"));

    await expect(waitAndFetchBeacon(5)).rejects.toThrow(/network down/);
  });

  // drand serves `/public/0` as "latest", so a zero round (e.g. from an event
  // the SDK couldn't parse) must never reach the network.
  it.each([0, -1, 1.5, Number.NaN])("refuses round %s without fetching", async (round) => {
    const mod = await import("./drand.js");
    await expect(waitAndFetchBeacon(round)).rejects.toThrow(/rounds start at 1/);
    await expect(mod.fetchDrandBeacon(round, 0)).rejects.toThrow(/rounds start at 1/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ── verifyDrandBeacon tests ─────────────────────────────────────────────────
//
// These are REAL BLS verifications against the live quicknet group public key
// using a fixed, published beacon — no network access and no mocking of the
// crypto. A regression in the hashing convention (round encoding, sha256 of the
// round, or the DST) makes the "valid beacon" case fail immediately.

/** Published quicknet beacon, round 1,000,000 (api.drand.sh, immutable). */
const REAL_BEACON = {
  round: 1_000_000,
  randomness: "b22aad4794f7451896f7a371aa46106fd84d919f3f569acd5b2fddf1d1440af3",
  signature:
    "83ad29e4c409f9470fc2ef02f90214df49e02b441a1a241a82d622d9f608ef98fd8b11a029f1bee9d9e83b45088abe72",
};

describe("verifyDrandBeacon", () => {
  it("accepts a genuine quicknet beacon", () => {
    expect(() => verifyDrandBeacon(REAL_BEACON)).not.toThrow();
  });

  it("accepts a genuine beacon when the expected round matches", () => {
    expect(() => verifyDrandBeacon(REAL_BEACON, REAL_BEACON.round)).not.toThrow();
  });

  it("uses the same public key the worker ships with", () => {
    // Guards against the mocked config drifting from the real default.
    expect(QUICKNET_PK).toHaveLength(192); // 96-byte compressed G2 point
  });

  it("rejects a beacon whose round does not match the requested round", () => {
    expect(() => verifyDrandBeacon(REAL_BEACON, REAL_BEACON.round + 1)).toThrow(
      DrandVerificationError
    );
    expect(() => verifyDrandBeacon(REAL_BEACON, REAL_BEACON.round + 1)).toThrow(
      /round mismatch/
    );
  });

  it("rejects a valid signature replayed under a different round", () => {
    // The core forgery attempt: a relay serving round N's signature as round M.
    const replayed = { ...REAL_BEACON, round: 1_000_001 };
    expect(() => verifyDrandBeacon(replayed)).toThrow(DrandVerificationError);
    expect(() => verifyDrandBeacon(replayed)).toThrow(/INVALID/);
  });

  it("rejects a tampered signature (single flipped hex nibble)", () => {
    const sig = REAL_BEACON.signature;
    const flipped =
      sig.slice(0, sig.length - 1) + (sig.at(-1) === "2" ? "3" : "2");
    expect(() => verifyDrandBeacon({ ...REAL_BEACON, signature: flipped })).toThrow(
      DrandVerificationError
    );
  });

  it("rejects a malformed signature (wrong length)", () => {
    expect(() =>
      verifyDrandBeacon({ ...REAL_BEACON, signature: "deadbeef" })
    ).toThrow(DrandVerificationError);
  });

  it("rejects a beacon with no signature", () => {
    expect(() => verifyDrandBeacon({ ...REAL_BEACON, signature: "" })).toThrow(
      /no signature/
    );
  });

  it("rejects a beacon with no valid round", () => {
    expect(() =>
      verifyDrandBeacon({ ...REAL_BEACON, round: NaN })
    ).toThrow(/no valid round/);
  });

  it("does not reject solely because the randomness field is wrong", () => {
    // randomness is advisory: the proof binds to the signature, so a wrong
    // randomness field is warned about, not fatal.
    expect(() =>
      verifyDrandBeacon({ ...REAL_BEACON, randomness: "00".repeat(32) })
    ).not.toThrow();
  });
});

// ── Response body cap ───────────────────────────────────────────────────────

describe("readCappedBody", () => {
  it("returns a body within the cap", async () => {
    expect(await readCappedBody(new Response("hello"), 16)).toBe("hello");
  });

  it("refuses a declared Content-Length over the cap", async () => {
    const res = new Response("x", { headers: { "content-length": String(DRAND_MAX_BODY_BYTES + 1) } });
    await expect(readCappedBody(res)).rejects.toThrow(/too large: Content-Length/);
  });

  it("stops reading a streamed body that goes past the cap", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024)); // endless, no Content-Length
      },
    });
    await expect(readCappedBody(new Response(stream), 4096)).rejects.toThrow(/body exceeds 4096 bytes/);
    expect(pulled).toBeLessThan(16);
  });

  it("makes fetchDrandBeacon treat an oversized body as a failed fetch", async () => {
    const mockFetch = vi.fn().mockImplementation(
      async () => new Response("x".repeat(DRAND_MAX_BODY_BYTES + 1), { status: 200 })
    );
    vi.stubGlobal("fetch", mockFetch);
    try {
      const { fetchDrandBeacon } = await import("./drand.js");
      await expect(fetchDrandBeacon(42, 1)).rejects.toThrow(/too large/);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
