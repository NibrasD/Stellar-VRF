/**
 * listener.test.ts — Unit tests for Soroban event listener recovery.
 *
 * Tests cover:
 *   - startListenerLoop exits gracefully when isActive returns false
 *   - startListenerLoop continues on handler errors (no crash)
 *   - startListenerLoop throws after repeated poll failures (supervisor hook)
 *   - periodic task (reconciliation) runs while active
 *   - a slow request or a slow periodic task does not stop polling (L-3)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mock all external dependencies ──────────────────────────────────────────

vi.mock("./config.js", () => ({
  WORKER_CONCURRENCY: 4,
  MAX_QUEUED_REQUESTS: 3,
  SOROBAN_RPC_URL: "https://rpc.test",
  CONTRACT_ADDRESS: "CTEST",
  POLL_INTERVAL_MS: 100,
  ORACLE_PUBLIC_KEY: "GTEST",
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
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

// Mock the entire stellar-sdk to avoid importing the real heavy module
vi.mock("@stellar/stellar-sdk", () => ({
  rpc: {
    Server: vi.fn(),
  },
  xdr: {},
  Address: { fromString: vi.fn() },
  scValToNative: vi.fn(),
  nativeToScVal: vi.fn(),
  TransactionBuilder: vi.fn(),
  Operation: {},
}));

// ── startListenerLoop tests ─────────────────────────────────────────────────

describe("startListenerLoop", () => {
  let startListenerLoop: typeof import("./listener.js")["startListenerLoop"];

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import("./listener.js");
    startListenerLoop = mod.startListenerLoop;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exits gracefully when isActive() returns false immediately", async () => {
    const mockServer = {
      getHealth: vi.fn().mockResolvedValue({
        latestLedger: 1000,
        oldestLedger: 500,
      }),
      getEvents: vi.fn().mockResolvedValue({ events: [] }),
    } as any;

    const handler = vi.fn();
    let callCount = 0;
    const isActive = () => {
      callCount++;
      return callCount <= 1; // active for init, then stop
    };

    await startListenerLoop(mockServer, handler, isActive);

    // Should have exited without calling handler
    expect(handler).not.toHaveBeenCalled();
  });

  it("continues processing when handler throws an error (no crash)", async () => {
    const mockServer = {
      getHealth: vi.fn().mockResolvedValue({
        latestLedger: 1000,
        oldestLedger: 500,
      }),
      getEvents: vi.fn().mockResolvedValue({ events: [] }),
    } as any;

    const handler = vi.fn().mockRejectedValue(new Error("handler failed"));
    let iterations = 0;
    const isActive = () => {
      iterations++;
      return iterations <= 3; // allow 3 iterations then stop
    };

    // Should NOT throw even though handler fails
    await expect(
      startListenerLoop(mockServer, handler, isActive)
    ).resolves.toBeUndefined();
  });

  it("gives up (throws) after repeated poll failures so the supervisor can act", async () => {
    // Previously every poll error was swallowed forever: a dead RPC produced a
    // leader that looked alive but never saw another event.
    const mockServer = {
      getHealth: vi
        .fn()
        .mockResolvedValueOnce({ latestLedger: 1000, oldestLedger: 500 }) // init
        .mockRejectedValue(new Error("ECONNREFUSED")),                    // every poll
      getEvents: vi.fn(),
    } as any;

    await expect(
      startListenerLoop(mockServer, vi.fn(), () => true)
    ).rejects.toThrow(/failed \d+ times in a row/);
  });

  it("runs the periodic task (reconciliation) while active", async () => {
    const mockServer = {
      getHealth: vi.fn().mockResolvedValue({ latestLedger: 1000, oldestLedger: 500 }),
      getEvents: vi.fn().mockResolvedValue({ events: [] }),
    } as any;
    const periodic = vi.fn().mockResolvedValue(undefined);
    let n = 0;

    await startListenerLoop(mockServer, vi.fn(), () => ++n <= 3, {
      periodic,
      periodicEveryMs: 0, // due on every iteration
    });

    expect(periodic).toHaveBeenCalled();
  });

  // ── L-3: no head-of-line blocking ──────────────────────────────────────────

  /** Let pending promise callbacks run. */
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** An RPC server whose polls return these request ids, one array per poll. */
  async function serverWithPolls(...polls: bigint[][]) {
    const sdk = (await import("@stellar/stellar-sdk")) as any;
    sdk.xdr.ScVal = { scvSymbol: () => ({ toXDR: () => "" }) };
    sdk.scValToNative.mockImplementation((v: unknown) => v);
    const utils = (await import("./utils.js")) as any;
    utils.sleep.mockImplementation(tick);
    const getEvents = vi.fn();
    for (const ids of polls) {
      getEvents.mockResolvedValueOnce({
        events: ids.map((id) => ({ ledger: 1000, value: [id, "GREQUESTER", 1, 5n] })),
      });
    }
    getEvents.mockResolvedValue({ events: [] });
    return {
      getHealth: vi.fn().mockResolvedValue({ latestLedger: 1000, oldestLedger: 500 }),
      getEvents,
    } as any;
  }

  it("keeps polling and serves later requests while an earlier one is stuck", async () => {
    const server = await serverWithPolls([1n], [2n]);
    let release!: () => void;
    const stuck = new Promise<void>((resolve) => (release = resolve));
    const handled: bigint[] = [];
    let active = true;

    await startListenerLoop(
      server,
      async ({ requestId }) => {
        if (requestId === 1n) await stuck;
        handled.push(requestId);
        if (requestId === 2n) active = false; // request 2 served: stop
      },
      () => active
    );

    expect(handled).toEqual([2n]); // before the fix the loop never got here
    release();
    await tick();
    expect(handled).toEqual([2n, 1n]);
  });

  it("keeps polling while the periodic task runs, and never overlaps it", async () => {
    const server = await serverWithPolls();
    const periodic = vi.fn(() => new Promise<void>(() => {})); // never finishes
    let polls = 0;
    server.getEvents.mockImplementation(async () => (polls++, { events: [] }));

    await startListenerLoop(server, vi.fn(), () => polls < 5, { periodic, periodicEveryMs: 0 });

    expect(polls).toBe(5);
    expect(periodic).toHaveBeenCalledTimes(1);
  });

  it("does not start queued requests once the session is over", async () => {
    const server = await serverWithPolls([1n, 2n, 3n, 4n, 5n]); // 4 slots: 5 waits
    const started: bigint[] = [];
    const releases: Array<() => void> = [];
    let active = true;

    await startListenerLoop(
      server,
      ({ requestId }) => {
        started.push(requestId);
        if (started.length === 4) active = false;
        return new Promise<void>((resolve) => releases.push(resolve));
      },
      () => active
    );
    for (const release of releases) release();
    await tick();

    expect(started).toEqual([1n, 2n, 3n, 4n]);
  });

  it("pauses polling while too many requests wait, then resumes without losing any", async () => {
    const server = await serverWithPolls([1n, 2n, 3n, 4n, 5n, 6n, 7n], [8n]); // 4 run, 3 wait
    const handled: bigint[] = [];
    const releases: Array<() => void> = [];
    let active = true;
    let loops = 0;

    const loop = startListenerLoop(
      server,
      async ({ requestId }) => {
        if (releases.length < 4) await new Promise<void>((resolve) => releases.push(resolve));
        handled.push(requestId);
        if (requestId === 8n) active = false;
      },
      () => (loops++, active)
    );
    while (loops < 20) await tick();
    expect(server.getEvents).toHaveBeenCalledTimes(1); // paused

    for (const release of releases) release();
    await loop;
    expect([...handled].sort()).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]);
  });
});
