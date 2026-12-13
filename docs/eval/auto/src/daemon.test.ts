import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { nextAction, type SpawnFn, startDaemon } from "./daemon.ts";

describe("nextAction", () => {
  it("decides", () => {
    expect(nextAction({ stopping: true, restarts: 0, maxRestarts: 5 })).toBe("none");
    expect(nextAction({ stopping: false, restarts: 4, maxRestarts: 5 })).toBe("restart");
    expect(nextAction({ stopping: false, restarts: 5, maxRestarts: 5 })).toBe("give_up");
  });
});

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  kill(sig: string) {
    this.killed.push(sig);
    queueMicrotask(() => this.die(null, sig));
    return true;
  }
  say(t: string) {
    this.stdout.write(t);
  }
  die(code: number | null, signal: string | null = null) {
    this.emit("close", code, signal);
  }
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function harness(script: ((c: FakeChild, n: number) => void)[], extra = {}) {
  const children: FakeChild[] = [];
  const spawnFn = ((_c: string, _a: string[]) => {
    const c = new FakeChild();
    children.push(c);
    const step = script[Math.min(children.length - 1, script.length - 1)];
    queueMicrotask(() => step?.(c, children.length));
    return c;
  }) as unknown as SpawnFn;
  const opts = {
    args: ["als.js"],
    token: "t",
    spawnFn,
    restartDelayMs: 0,
    readyTimeoutMs: 100,
    stopTimeoutMs: 100,
    ...extra,
  };
  return { children, start: () => startDaemon(opts) };
}

const ready = (c: FakeChild) => c.say("syncing a/b\n");

describe("daemon watchdog", () => {
  it("restarts after an unexpected exit and records downtime", async () => {
    let t = 0;
    const h = harness([ready], { now: () => (t += 1000) });
    const d = await h.start();
    h.children[0]?.die(0, "SIGTERM");
    await tick();
    expect(h.children).toHaveLength(2);
    expect(d.restarts()).toBe(1);
    expect(d.gaveUp()).toBe(false);
    expect(d.log()).toContain(
      "[runner] daemon exited unexpectedly (code 0, signal SIGTERM); restarting",
    );
    expect(d.downtimeMs()).toBeGreaterThan(0);
    await d.stop();
  });

  it("retries failed attempts (lock held) until one is ready", async () => {
    const h = harness([
      ready,
      (c) => {
        c.say("already running\n");
        c.die(1);
      },
      ready,
    ]);
    const d = await h.start();
    h.children[0]?.die(0, "SIGTERM");
    await tick(40);
    expect(h.children).toHaveLength(3);
    expect(d.restarts()).toBe(2);
    expect(d.gaveUp()).toBe(false);
    await d.stop();
  });

  it("ignores the old ready line when judging a restart", async () => {
    const h = harness([ready, () => {}, ready], { readyTimeoutMs: 20 });
    const d = await h.start();
    h.children[0]?.die(0);
    await tick(80);
    expect(h.children).toHaveLength(3);
    expect(h.children[1]?.killed).toContain("SIGTERM");
    await d.stop();
  });

  it("gives up after maxRestarts without throwing", async () => {
    const h = harness([ready, (c) => c.die(1)], { maxRestarts: 2 });
    const d = await h.start();
    h.children[0]?.die(0);
    await tick(60);
    expect(d.gaveUp()).toBe(true);
    expect(d.restarts()).toBe(2);
    expect(h.children).toHaveLength(3);
    await d.stop();
    expect(d.downtimeMs()).toBeGreaterThanOrEqual(0);
  });

  it("stop() disables restarts", async () => {
    const h = harness([ready]);
    const d = await h.start();
    await d.stop();
    await tick(30);
    expect(h.children).toHaveLength(1);
    expect(d.restarts()).toBe(0);
    expect(h.children[0]?.killed).toEqual(["SIGTERM"]);
  });

  it("throws when the first start fails", async () => {
    const h = harness([(c) => c.die(1)]);
    await expect(h.start()).rejects.toThrow("exited early");
  });
});
