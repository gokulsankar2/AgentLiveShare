/**
 * The git side of a handoff test: save the first half on the test repo under refs/handoff/, put it back, find what to
 * grade, and measure how much of the first developer's work is gone. All of it runs in the runner's own clone, so the
 * simulated developers' clones never hold anything they didn't fetch themselves.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../../record-run.mjs";
import type { Arm } from "./config.ts";
import { DATA_BRANCH } from "./guard.ts";
import { pushedBranches } from "./land-branch.ts";
import { assertCloneGuard, baselineFromRefs, type Guard, parseLsRemote } from "./reset.ts";

export interface RunnerClone {
  clone: string;
  workDir: string;
  testRepo: string;
  guard?: Guard;
}

const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);
const AGENT_SYNC = "refs/heads/agent-sync";

export const handoffRef = (runId: string, name: "branch" | "agent-sync" | "staging") =>
  `refs/handoff/${runId}/${name}`;

const run = async (clone: string, args: string[], auth = false) =>
  String(await git(clone, args, { auth }));

export const fetchRemote = async (clone: string) => {
  await run(clone, ["fetch", "-q", "--prune", "--tags", "origin"], true);
};

export const remoteRefs = async (clone: string) =>
  parseLsRemote(await run(clone, ["ls-remote", "origin"], true));

export async function readBaseline(clone: string): Promise<string> {
  const sha = baselineFromRefs(await remoteRefs(clone));
  if (!sha) throw new Error("the v0-baseline tag is not on the remote");
  return sha;
}

async function push(c: RunnerClone, spec: string) {
  await assertCloneGuard(c);
  // Never forced: a saved state is written once, and restored onto a freshly reset remote.
  await run(c.clone, ["push", "-q", "origin", spec], true);
}

/** `line` as the last point of the "Conventions" list. */
export function withConvention(claudeMd: string, line: string): string {
  const m = /^## Conventions\n+(?:[-*] .*\n|[ \t]+\S.*\n)+/m.exec(claudeMd);
  if (!m) throw new Error('CLAUDE.md has no "## Conventions" list');
  const end = m.index + m[0].length;
  return `${claudeMd.slice(0, end)}- ${line}\n${claudeMd.slice(end)}`;
}

/** One commit on staging that adds the line to CLAUDE.md. Call after a remote reset. Returns its sha. */
export async function addClaudeLine(
  c: RunnerClone,
  o: { baselineSha: string; line: string },
): Promise<string> {
  await fetchRemote(c.clone);
  await run(c.clone, ["checkout", "-q", "-f", "--detach", o.baselineSha]);
  const path = join(c.clone, "CLAUDE.md");
  await writeFile(path, withConvention(await readFile(path, "utf8"), o.line));
  // The title gives nothing away: a later developer who reads the log gets no hint from it.
  await run(c.clone, ["commit", "-q", "-m", "docs: update CLAUDE.md", "--", "CLAUDE.md"]);
  const sha = (await run(c.clone, ["rev-parse", "HEAD"])).trim();
  await push(c, `${sha}:refs/heads/staging`);
  return sha;
}

/** Brings a developer's fresh clone, which is on staging, to the remote's staging. Fetches nothing else. */
export async function updateStaging(clone: string, sha: string) {
  await run(clone, ["fetch", "-q", "origin", "staging"], true);
  await run(clone, ["merge", "-q", "--ff-only", "origin/staging"]);
  if ((await run(clone, ["rev-parse", "HEAD"])).trim() !== sha)
    throw new Error("the developer's clone is not at the expected staging commit");
}

export async function saveState(
  c: RunnerClone,
  o: { runId: string; branchSha: string; agentSyncSha: string; stagingSha?: string },
) {
  await fetchRemote(c.clone);
  await push(c, `${o.branchSha}:${handoffRef(o.runId, "branch")}`);
  await push(c, `${o.agentSyncSha}:${handoffRef(o.runId, "agent-sync")}`);
  if (o.stagingSha) await push(c, `${o.stagingSha}:${handoffRef(o.runId, "staging")}`);
  const refs = await remoteRefs(c.clone);
  if (
    refs.get(handoffRef(o.runId, "branch")) !== o.branchSha ||
    refs.get(handoffRef(o.runId, "agent-sync")) !== o.agentSyncSha ||
    refs.get(handoffRef(o.runId, "staging")) !== o.stagingSha
  )
    throw new Error("the handoff state did not save");
}

/** Puts the saved branch back under its name, and in the als arm the saved agent-sync. Call after a remote reset. */
export async function restoreState(
  c: RunnerClone,
  o: {
    runId: string;
    branch: string;
    branchSha: string;
    agentSyncSha: string;
    stagingSha?: string;
    arm: Arm;
  },
) {
  if (["main", "staging", "agent-sync", DATA_BRANCH].includes(o.branch))
    throw new Error(`refusing to restore a branch named ${o.branch}`);
  await run(
    c.clone,
    ["fetch", "-q", "origin", `+refs/handoff/${o.runId}/*:refs/handoff/${o.runId}/*`],
    true,
  );
  await push(c, `${o.branchSha}:refs/heads/${o.branch}`);
  if (o.stagingSha) await push(c, `${o.stagingSha}:refs/heads/staging`);
  if (o.arm === "als") await push(c, `${o.agentSyncSha}:${AGENT_SYNC}`);
  const refs = await remoteRefs(c.clone);
  if (refs.get(`refs/heads/${o.branch}`) !== o.branchSha)
    throw new Error(`restore failed: ${o.branch} is not at the saved commit`);
  if (o.stagingSha && refs.get("refs/heads/staging") !== o.stagingSha)
    throw new Error("restore failed: staging is not at the saved commit");
  const sync = refs.get(AGENT_SYNC);
  if (o.arm === "als" ? sync !== o.agentSyncSha : sync !== undefined)
    throw new Error(
      o.arm === "als"
        ? "restore failed: agent-sync is not at the saved commit"
        : "agent-sync exists in the control arm",
    );
}

/** The first developer's branch: the newest remote head by that author. Fetch first. */
export async function newestBranchBy(clone: string, author: string) {
  return (await pushedBranches(clone)).find((b) => b.author === author) ?? null;
}

/** An agent's card on agent-sync as it is on the remote now, or null. */
export async function readCard(clone: string, agentId: string) {
  try {
    await run(
      clone,
      ["fetch", "-q", "origin", `+${AGENT_SYNC}:refs/als-recorder/agent-sync`],
      true,
    );
    const sha = (await run(clone, ["rev-parse", "refs/als-recorder/agent-sync"])).trim();
    const text = await run(clone, ["show", `${sha}:.agents/sessions/${agentId}.json`]);
    return {
      card: JSON.parse(text) as { status?: string; updatedAt?: string; git?: { head?: string } },
      bytes: Buffer.byteLength(text, "utf8"),
      agentSyncSha: sha,
    };
  } catch {
    return null;
  }
}

/**
 * What to grade after a second run: staging if it moved; otherwise the newest of the branches the second developer
 * pushed and the handed-off branch if it moved; otherwise nothing. Fetch first.
 */
export async function gradingTarget(
  clone: string,
  /** `baselineSha`: where staging stood when the second developer started. */
  o: { baselineSha: string; branch: string; branchSha: string; author: string },
): Promise<{ ref: string; sha: string; merged: boolean } | null> {
  const staging = (await run(clone, ["rev-parse", "refs/remotes/origin/staging"])).trim();
  if (staging !== o.baselineSha) return { ref: "staging", sha: staging, merged: true };
  const found = (await pushedBranches(clone)).find((b) =>
    b.branch === o.branch ? b.sha !== o.branchSha : b.author === o.author,
  );
  return found ? { ref: found.branch, sha: found.sha, merged: false } : null;
}

async function changedFiles(clone: string, from: string, to: string): Promise<string[]> {
  const out = await run(clone, ["diff", "--numstat", "--no-renames", "-z", from, to]);
  return out
    .split("\0")
    .filter(Boolean)
    .map((l) => l.split("\t") as [string, string, string])
    .filter(
      ([added, , path]) =>
        added !== "-" && added !== "0" && !LOCKFILES.has(path.split("/").pop() ?? ""),
    )
    .map(([, , path]) => path);
}

/** Lines of these files at `commit` that `git blame -w` gives to `author`'s commits after the baseline. */
async function linesBy(
  clone: string,
  baseline: string,
  commit: string,
  files: string[],
  author: string,
) {
  let n = 0;
  for (const file of files) {
    const out = await run(clone, [
      "blame",
      "-w",
      "--line-porcelain",
      `${baseline}..${commit}`,
      "--",
      file,
    ]);
    let by = "";
    let boundary = false;
    for (const line of out.split("\n")) {
      if (line.startsWith("author ")) by = line.slice(7);
      else if (line === "boundary") boundary = true;
      else if (line.startsWith("\t")) {
        // Content lines end each entry. A boundary line is older than the range, so not the author's work.
        if (by === author && !boundary) n++;
        boundary = false;
      }
    }
  }
  return n;
}

/**
 * The share of the lines the first developer added (outside lockfiles) that blame no longer gives them on the final
 * commit. Counted by author, so a rebase that keeps the author keeps the credit; a squash does not.
 */
export async function thrownAwayShare(
  clone: string,
  o: { baselineSha: string; branchSha: string; finalSha: string; author: string },
): Promise<number | null> {
  const added = await linesBy(
    clone,
    o.baselineSha,
    o.branchSha,
    await changedFiles(clone, o.baselineSha, o.branchSha),
    o.author,
  );
  if (!added) return null;
  const kept = await linesBy(
    clone,
    o.baselineSha,
    o.finalSha,
    await changedFiles(clone, o.baselineSha, o.finalSha),
    o.author,
  );
  return Math.round((1 - Math.min(kept, added) / added) * 1000) / 1000;
}
