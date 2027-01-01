import { describe, it, expect, vi } from "vitest";
import { KeyedMutex, TaskPool } from "./concurrency.js";

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

describe("KeyedMutex", () => {
  it("serializes work for one key in arrival order", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const job = (name: string, ms: number) =>
      m.run("acct", async () => {
        log.push(`start ${name}`);
        await tick(ms);
        log.push(`end ${name}`);
      });
    await Promise.all([job("a", 5), job("b", 1), job("c", 1)]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("different keys do not block each other", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    await Promise.all([
      m.run("x", async () => { log.push("x1"); await tick(5); log.push("x2"); }),
      m.run("y", async () => { log.push("y1"); await tick(1); log.push("y2"); }),
    ]);
    expect(log.indexOf("y2")).toBeLessThan(log.indexOf("x2"));
  });

  it("a rejected job releases the lock", async () => {
    const m = new KeyedMutex();
    await expect(m.run("k", async () => { throw new Error("fail"); })).rejects.toThrow("fail");
    await expect(m.run("k", async () => 7)).resolves.toBe(7);
  });
});

describe("TaskPool", () => {
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };

  it("returns at once, never exceeds the limit, and runs every task", async () => {
    const pool = new TaskPool(3);
    let inFlight = 0;
    let peak = 0;
    let done = 0;
    for (let i = 0; i < 10; i++) {
      pool.submit(String(i), async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        done++;
      });
    }
    expect(pool.running).toBe(3);
    expect(pool.queued).toBe(7);
    await pool.onIdle();
    expect(peak).toBe(3);
    expect(done).toBe(10);
  });

  it("refuses a key that is queued or running, and accepts it again afterwards", async () => {
    const pool = new TaskPool(1);
    const g = gate();
    expect(pool.submit("a", () => g.opened)).toBe("accepted");
    expect(pool.submit("b", async () => {})).toBe("accepted");
    expect(pool.submit("a", async () => {})).toBe("duplicate"); // running
    expect(pool.submit("b", async () => {})).toBe("duplicate"); // queued
    g.open();
    await pool.onIdle();
    expect(pool.submit("a", async () => {})).toBe("accepted");
  });

  it("reports a failing task and keeps going", async () => {
    const onError = vi.fn();
    const pool = new TaskPool(1, onError);
    const after = vi.fn(async () => {});
    pool.submit("bad", async () => {
      throw new Error("boom");
    });
    pool.submit("good", after);
    await pool.onIdle();
    expect(onError).toHaveBeenCalledWith("bad", expect.any(Error));
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("dropQueued forgets waiting tasks only, and frees their keys", async () => {
    const pool = new TaskPool(1);
    const g = gate();
    const stale = vi.fn(async () => {});
    const fresh = vi.fn(async () => {});
    pool.submit("running", () => g.opened);
    pool.submit("waiting", stale);
    expect(pool.dropQueued()).toBe(1);
    expect(pool.submit("waiting", fresh)).toBe("accepted");
    expect(pool.submit("running", stale)).toBe("duplicate");
    g.open();
    await pool.onIdle();
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("rejects a limit that is not a number", () => {
    expect(() => new TaskPool(NaN)).toThrow(RangeError);
  });
});
