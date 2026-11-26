import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPath, MemoryRemote, MemoryTransport } from "@als/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DaemonIo, daemonCommand } from "./daemon.js";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const SID = "aaaaaaaa-1111-4111-8111-111111111111";
const TOKEN = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"; // not a real token

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-cli-daemon-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function fakeIo(
  opts: { env?: Record<string, string>; ticks?: number; remote?: MemoryRemote } = {},
) {
  let now = T0;
  const err: string[] = [];
  const controller = new AbortController();
  let ticks = 0;
  const made: { owner: string; repo: string; token: string }[] = [];
  const remote = opts.remote ?? new MemoryRemote(() => now);
  const io: DaemonIo = {
    stdout: () => {},
    stderr: (s) => err.push(s),
    env: opts.env ?? { ALS_GITHUB_TOKEN: TOKEN },
    exec: (cmd, args) =>
      args.includes("--short") ? "abc1234" : cmd === "git" ? "/work/widgets" : undefined,
    makeTransport: (o) => {
      made.push(o);
      return new MemoryTransport(remote);
    },
    signal: controller.signal,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      if (++ticks >= (opts.ticks ?? 3)) controller.abort();
    },
  };
  return { io, err, made, remote };
}

describe("als daemon", () => {
  it("requires --repo (never inferred from origin), a token, and a login", async () => {
    const noRepo = fakeIo();
    expect(await daemonCommand(["--login", "alice"], noRepo.io)).toBe(2);
    expect(noRepo.err.join("")).toContain("--repo <owner/name> is required");

    const badRepo = fakeIo();
    expect(
      await daemonCommand(["--repo", "https://github.com/a/b", "--login", "alice"], badRepo.io),
    ).toBe(2);

    const noToken = fakeIo({ env: {} });
    expect(await daemonCommand(["--repo", "acme/widgets", "--login", "alice"], noToken.io)).toBe(2);
    expect(noToken.err.join("")).toContain("ALS_GITHUB_TOKEN");

    const noLogin = fakeIo();
    noLogin.io.exec = (_c, args) =>
      args.includes("--show-toplevel") ? "/work/widgets" : undefined;
    expect(await daemonCommand(["--repo", "acme/widgets"], noLogin.io)).toBe(2);
  });

  it("publishes a session, writes view.json, logs calls/hr, and never prints the token", async () => {
    const file = join(root, `${SID}.jsonl`);
    await writeFile(
      file,
      `${JSON.stringify({
        type: "user",
        sessionId: SID,
        cwd: "/work/widgets",
        gitBranch: "main",
        timestamp: new Date(T0).toISOString(),
        message: { role: "user", content: "Add refresh-token rotation to the auth middleware" },
      })}\n`,
    );
    const { io, err, made, remote } = fakeIo({ ticks: 70 });
    const stateDir = join(root, "state");
    const code = await daemonCommand(
      ["--repo", "acme/widgets", "--login", "alice", "--state-dir", stateDir, "--session", file],
      io,
    );
    expect(code).toBe(0);
    expect(made).toEqual([{ owner: "acme", repo: "widgets", token: TOKEN }]);
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toContain("refresh-token rotation");
    const view = JSON.parse(await readFile(join(stateDir, "view.json"), "utf8"));
    expect(view.agents["alice--aaaaaaaa"].card.intent).toBe(
      "Add refresh-token rotation to the auth middleware",
    );
    const log = err.join("");
    expect(log).toContain("syncing /work/widgets as alice → acme/widgets:agent-sync");
    expect(log).toContain("pushed alice--aaaaaaaa seq 0 (first)");
    expect(log).toMatch(
      /calls in the last hour: \d+ polls .*~\d+ rate-limited requests by this daemon; GitHub limit 5000\/5000 left for the token/,
    );
    expect(log).not.toContain(TOKEN);
  });

  it("refuses to start a second daemon for the same repo", async () => {
    const stateDir = join(root, "state");
    const first = fakeIo({ ticks: 1 });
    // Hold the lock: start a daemon whose loop is still running.
    const sleeping = new Promise<void>((resolve) => {
      first.io.sleep = async () => {
        resolve();
        await new Promise((r) => setTimeout(r, 20));
      };
    });
    const controller = new AbortController();
    first.io.signal = controller.signal;
    const running = daemonCommand(
      [
        "--repo",
        "acme/widgets",
        "--login",
        "alice",
        "--state-dir",
        stateDir,
        "--session",
        join(root, "none.jsonl"),
      ],
      first.io,
    );
    await sleeping;
    const second = fakeIo();
    expect(
      await daemonCommand(
        ["--repo", "acme/widgets", "--login", "alice", "--state-dir", stateDir],
        second.io,
      ),
    ).toBe(1);
    expect(second.err.join("")).toContain("already running for github.com/acme/widgets");
    controller.abort();
    expect(await running).toBe(0);
  });
});

describe("als daemon --tier2", () => {
  it("refuses to start without Anthropic credentials", async () => {
    const { io, err } = fakeIo();
    io.makeTier2 = () => {
      throw new Error("no credentials");
    };
    expect(
      await daemonCommand(
        ["--repo", "acme/widgets", "--login", "alice", "--state-dir", join(root, "s"), "--tier2"],
        io,
      ),
    ).toBe(2);
    expect(err.join("")).toContain("--tier2 needs Anthropic credentials");
  });

  it("refuses to start when the up-front credential check finds none", async () => {
    const { io, err } = fakeIo();
    let calls = 0;
    io.makeTier2 = () => ({
      summarize: async () => {
        calls++;
        throw new Error("unreachable in this test");
      },
      check: async () => "no_credentials",
    });
    expect(
      await daemonCommand(
        ["--repo", "acme/widgets", "--login", "alice", "--state-dir", join(root, "s"), "--tier2"],
        io,
      ),
    ).toBe(2);
    expect(err.join("")).toContain("--tier2 needs Anthropic credentials");
    expect(calls).toBe(0);
  });

  it("reports Tier-2 calls and cost on the metrics line", async () => {
    const file = join(root, `${SID}.jsonl`);
    await writeFile(
      file,
      `${JSON.stringify({ type: "user", sessionId: SID, cwd: "/work/widgets", gitBranch: "main", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "Add refresh-token rotation to the auth middleware" } })}\n`,
    );
    const { io, err } = fakeIo({ ticks: 5 });
    io.makeTier2 = () => ({
      summarize: async () => ({
        output: { intent: "Rotate tokens.", summary: "", decisions: [], blockers: [] },
        inputTokens: 1000,
        outputTokens: 100,
      }),
    });
    expect(
      await daemonCommand(
        [
          "--repo",
          "acme/widgets",
          "--login",
          "alice",
          "--state-dir",
          join(root, "s"),
          "--session",
          file,
          "--tier2",
        ],
        io,
      ),
    ).toBe(0);
    expect(err.join("")).toMatch(
      /tier-2 since start: 1 calls \(0 failed\), 1000 in \/ 100 out tokens, ~\$0\.0001/,
    );
  });
});
