import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { main as exportMain } from "../../export-usage.mjs";
import { git, hasWorkInStatus, summarizeUsage } from "../../record-run.mjs";

/** `git log --format=%an` output: did `author` commit anything? Author is the signal because fast-forwards have no merge commit. */
export function hasCommitBy(authorsText: string, author: string): boolean {
  return authorsText.split("\n").some((l) => l.trim() === author);
}

export function createProbes(o: {
  cloneFirst: string;
  cloneSecond: string;
  runDir: string;
  startIso: string;
  firstAuthor: string;
  now?: () => Date;
}) {
  const now = o.now ?? (() => new Date());
  let workStartedAt: string | null = null;
  return {
    get workStartedAt() {
      return workStartedAt;
    },
    async secondHasStarted(): Promise<boolean> {
      if (workStartedAt) return true;
      const out = join(o.runDir, "probe-second-usage.json");
      try {
        await exportMain(
          ["--repo-path", o.cloneSecond, "--since", o.startIso, "--out", out],
          () => {},
        );
        const edit = summarizeUsage(JSON.parse(await readFile(out, "utf8"))).firstEditAt;
        if (edit) {
          workStartedAt = edit;
          return true;
        }
      } catch {
        /* fall through to git status */
      }
      const porcelain = String(
        await git(o.cloneSecond, ["--no-optional-locks", "status", "--porcelain"]),
      );
      if (hasWorkInStatus(porcelain)) {
        workStartedAt = now().toISOString();
        return true;
      }
      return false;
    },
    async firstMergeOnStaging(): Promise<boolean> {
      await git(
        o.cloneFirst,
        ["fetch", "-q", "origin", "+refs/heads/staging:refs/als-recorder/staging"],
        { auth: true },
      );
      const since = new Date(Date.parse(o.startIso) - 60_000).toISOString();
      const text = String(
        await git(o.cloneFirst, [
          "log",
          "--first-parent",
          "refs/als-recorder/staging",
          `--since=${since}`,
          "--format=%an",
        ]),
      );
      return hasCommitBy(text, o.firstAuthor);
    },
  };
}
