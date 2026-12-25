// fetchTasklane (docs/eval/record-run.mjs) against scratch repos. A control run has no agent-sync branch; one fetch
// naming both refs used to fail as a whole and leave staging stale (auto-20261213-060039 judged "no merge seen").
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchTasklane, landedMerges } from "../../record-run.mjs";

const run = promisify(execFile);
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
const g = async (cwd: string, ...args: string[]) =>
  (await run("git", [...ID, ...args], { cwd })).stdout.trim();

let root = "";
let remote = "";
let work = "";
let clone = "";
const since = new Date(Date.now() - 60_000).toISOString();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "als-fetch-"));
  remote = join(root, "r.git");
  work = join(root, "work");
  clone = join(root, "clone");
  await run("git", ["init", "--bare", "-q", "-b", "main", remote]);
  await run("git", ["clone", "-q", remote, work]);
  await writeFile(join(work, "a.txt"), "a");
  await g(work, "add", "-A");
  await g(work, "commit", "-qm", "base");
  await g(work, "push", "-q", "origin", "HEAD:refs/heads/staging");
  await run("git", ["clone", "-q", remote, clone]);
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const mergeFeature = async (name: string) => {
  await g(work, "checkout", "-q", "-b", name, "origin/staging");
  await writeFile(join(work, `${name.replace("/", "-")}.txt`), name);
  await g(work, "add", "-A");
  await g(work, "commit", "-qm", `work on ${name}`);
  await g(work, "fetch", "-q", "origin");
  await g(work, "checkout", "-q", "-B", "st", "origin/staging");
  await g(work, "merge", "-q", "--no-ff", name, "-m", `Merge ${name} into staging`);
  await g(work, "push", "-q", "origin", "HEAD:refs/heads/staging");
};

describe("fetchTasklane", () => {
  it("sees new staging merges when there is no agent-sync branch (control arm)", async () => {
    await mergeFeature("feature/one");
    const first = await fetchTasklane(clone, since);
    expect(first.cards).toEqual([]);
    expect(first.staging.filter((c: { isMerge: boolean }) => c.isMerge)).toHaveLength(1);
    await mergeFeature("feature/two");
    const second = await fetchTasklane(clone, since);
    expect(
      second.staging
        .filter((c: { isMerge: boolean }) => c.isMerge)
        .map((c: { subject: string }) => c.subject),
    ).toEqual(["Merge feature/two into staging", "Merge feature/one into staging"]);
  });

  it("drops the local agent-sync copy once the remote branch is gone", async () => {
    await g(work, "checkout", "-q", "--orphan", "cards");
    await g(work, "rm", "-rq", "--cached", ".");
    await run("mkdir", ["-p", join(work, ".agents", "sessions")]);
    await writeFile(
      join(work, ".agents", "sessions", "x--12345678.json"),
      JSON.stringify({ agentId: "x--12345678", seq: 0 }),
    );
    await g(work, "add", ".agents");
    await g(work, "commit", "-qm", "card");
    await g(work, "push", "-q", "origin", "HEAD:refs/heads/agent-sync");
    expect((await fetchTasklane(clone, since)).cards).toHaveLength(1);
    await g(work, "push", "-q", "origin", ":refs/heads/agent-sync");
    expect((await fetchTasklane(clone, since)).cards).toEqual([]);
  });

  it("ignores merges of origin/staging into a feature branch", async () => {
    await g(work, "checkout", "-f", "-B", "st", "origin/staging");
    await g(work, "clean", "-fdq");
    await g(work, "checkout", "-q", "-b", "feature/three", "origin/staging");
    await writeFile(join(work, "feature-three.txt"), "three");
    await g(work, "add", "-A");
    await g(work, "commit", "-qm", "work on three");
    // Advance staging via another feature branch first, then pull origin/staging onto feature/three.
    await mergeFeature("feature/producer");
    await g(work, "checkout", "-q", "feature/three");
    await g(
      work,
      "merge",
      "-q",
      "--no-ff",
      "origin/staging",
      "-m",
      "Merge origin/staging into feature/three",
    );
    await g(work, "checkout", "-q", "-B", "st", "origin/staging");
    await g(
      work,
      "merge",
      "-q",
      "--no-ff",
      "feature/three",
      "-m",
      "Merge feature/three into staging",
    );
    await g(work, "push", "-q", "origin", "HEAD:refs/heads/staging");
    const { staging } = await fetchTasklane(clone, since);
    const subjects = landedMerges(staging).map((c: { subject: string }) => c.subject);
    expect(subjects).toEqual([
      "Merge feature/three into staging",
      "Merge feature/producer into staging",
      "Merge feature/two into staging",
      "Merge feature/one into staging",
    ]);
  });

  it("still sees the producer's merge when the consumer synced and merged from a stale staging", async () => {
    const run = (...a: string[]) => g(work, ...a);
    const merge = (what: string, msg: string) => run("merge", "-q", "--no-ff", what, "-m", msg);
    await run("fetch", "-q", "origin");
    await run("checkout", "-f", "-B", "stale", "origin/staging");
    await run("checkout", "-q", "-B", "feature/consumer", "stale");
    await writeFile(join(work, "consumer.txt"), "c");
    await run("add", "-A");
    await run("commit", "-qm", "consumer work");
    await mergeFeature("feature/producer2");
    await run("fetch", "-q", "origin");
    await run("checkout", "-q", "feature/consumer");
    await merge("origin/staging", "Merge origin/staging into feature/consumer; adapt");
    await run("checkout", "-q", "stale");
    await merge("feature/consumer", "Merge feature/consumer into staging");
    // A plain (fast-forward) push: the stale staging already contains the producer's merge through the sync.
    await run("push", "-q", "origin", "HEAD:refs/heads/staging");
    const { staging } = await fetchTasklane(clone, since);
    const merges = landedMerges(staging);
    const subjects = merges.map((c: { subject: string }) => c.subject);
    // Only the tip's place is certain: these commits share a second, and git log breaks date ties either way.
    expect(subjects[0]).toBe("Merge feature/consumer into staging");
    expect(subjects).toContain("Merge feature/producer2 into staging");
  });
});
