import { describe, expect, it } from "vitest";
import { MemoryRemote, MemoryTransport } from "./memory.js";
import { MeteredTransport } from "./metrics.js";
import { agentPath, RateLimitedError, type SyncTransport } from "./transport.js";

// docs/ARCHITECTURE.md §2.4 (metrics, rate limits). Nov 2026 review fixes.

const T0 = Date.parse("2026-11-20T10:00:00Z");

describe("sync: MeteredTransport", () => {
  it("holds back every caller while a retry-after that any one caller got is running", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const inner = new MemoryTransport(remote, {});
    let limited = true;
    const flaky: SyncTransport = {
      readIndex: (e) => inner.readIndex(e),
      readBlob: (s) => inner.readBlob(s),
      rateLimit: () => inner.rateLimit(),
      writeFile: async (p, c, s) => {
        if (limited) throw new RateLimitedError(60_000);
        return inner.writeFile(p, c, s);
      },
    };
    const m = new MeteredTransport(flaky, () => now);
    await expect(m.writeFile(agentPath("a--12345678"), "{}")).rejects.toBeInstanceOf(
      RateLimitedError,
    );
    limited = false;
    // The poller must wait too, without making a request.
    now += 10_000;
    const err = await m.readIndex().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBe(50_000);
    expect(inner.calls.readIndex).toBe(0);
    expect(m.perHour().gated).toBe(1);
    now += 50_000;
    await expect(m.readIndex()).resolves.toBeTruthy();
    expect(inner.calls.readIndex).toBe(1);
  });

  it("counts a GC delete that found a changed card apart from write conflicts", async () => {
    const remote = new MemoryRemote(() => T0);
    const m = new MeteredTransport(new MemoryTransport(remote, {}), () => T0);
    const path = agentPath("a--12345678");
    await m.writeFile(path, "{}");
    expect(await m.deleteFile?.(path, "f".repeat(40))).toEqual({ conflict: true });
    expect(m.perHour()).toMatchObject({ delete: 1, deleteConflict: 1, conflict: 0 });
  });
});
