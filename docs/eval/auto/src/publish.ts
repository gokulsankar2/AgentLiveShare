import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DATA_BRANCH,
  git as recorderGit,
  publish as recorderPublish,
  main as recordMain,
} from "../../record-run.mjs";
import type { Arm } from "./config.ts";
import type { RunResult } from "./result.ts";

type Role = "first" | "second";

const workStartedAt = (r: RunResult): string | null =>
  (r as RunResult & { workStartedAt?: string | null }).workStartedAt ?? null;

/** The recorder's own run id for an attempt (record-run.mjs: `s<scenario>-<arm>-<attempt>`). */
export const recorderRunId = (arm: Arm, runId: string) => `s1-${arm}-${runId}`;

export interface PublishInput {
  arm: Arm;
  /** The runner's run id; used as the recorder's `--attempt`. */
  runId: string;
  runDir: string;
  startIso: string;
  logins: Record<Role, string>;
  clones: Record<Role, string>;
  dataDir: string;
  dataRemote: string;
  result: RunResult;
}

export interface PublishDeps {
  recordMain: (argv: string[], log: (m: string) => void) => Promise<number>;
  git: (cwd: string, args: string[], opts?: { auth?: boolean }) => Promise<string>;
  /** record-run's `publish(dir, message, push, log)`: commit as als-recorder and push to eval-data. */
  commitAndPush: (
    dir: string,
    message: string,
    push: boolean,
    log: (m: string) => void,
  ) => Promise<void>;
  exists: (path: string) => boolean;
  mkdir: (path: string) => Promise<void>;
  writeFile: (path: string, text: string) => Promise<void>;
  log: (m: string) => void;
}

export const realPublishDeps = (log: (m: string) => void): PublishDeps => ({
  recordMain: recordMain as PublishDeps["recordMain"],
  git: recorderGit as PublishDeps["git"],
  commitAndPush: recorderPublish as PublishDeps["commitAndPush"],
  exists: existsSync,
  mkdir: async (p) => {
    await mkdir(p, { recursive: true });
  },
  writeFile: (p, t) => writeFile(p, t),
  log,
});

/**
 * The record-run.mjs arguments that replay one finished role. `--since` makes the recorder treat the run start as
 * `startIso` and skip grading itself; `--grade-file` hands the first role the grade finalize already computed.
 * Control runs pass an empty `--als-log`, so the recorder does not go looking for an unrelated VS Code ALS log.
 */
export function buildRecordArgs(i: PublishInput, role: Role): string[] {
  const alsLog = i.arm === "als" ? join(i.runDir, `${role}-daemon.log`) : "";
  return [
    "--scenario",
    "1",
    "--arm",
    i.arm,
    "--attempt",
    i.runId,
    "--person",
    i.logins[role],
    "--role",
    role,
    "--repo-path",
    i.clones[role],
    "--since",
    i.startIso,
    "--once",
    "--skip-preflight",
    "--data-dir",
    i.dataDir,
    "--data-remote",
    i.dataRemote,
    "--als-log",
    alsLog,
    ...(role === "first" ? ["--grade-file", join(i.runDir, "grade.json")] : []),
    // Only the second role's start matters to the verdict, and only the runner's probe saw it live.
    ...(role === "second" && workStartedAt(i.result)
      ? ["--work-started-at", workStartedAt(i.result) as string]
      : []),
  ];
}

/**
 * Second first, then first (so first's verdict sees both summaries), then second again (so second's verdict sees
 * first's summary too).
 */
export const PUBLISH_ORDER: Role[] = ["second", "first", "second"];

/** The data clone pushes through `gh`, like the test clones: repo-local helper, no token anywhere. */
export async function prepareDataClone(i: PublishInput, d: PublishDeps): Promise<void> {
  if (!d.exists(join(i.dataDir, ".git"))) {
    await d.mkdir(i.dataDir);
    await d.git(i.dataDir, ["init", "-q"]);
    await d.git(i.dataDir, ["remote", "add", "origin", i.dataRemote]);
  }
  await d.git(i.dataDir, ["config", "--local", "--replace-all", "credential.helper", ""]);
  await d.git(i.dataDir, [
    "config",
    "--local",
    "--add",
    "credential.helper",
    "!gh auth git-credential",
  ]);
}

export interface PublishOutcome {
  ok: boolean;
  recorderRunId: string;
  error?: string;
}

/** Never throws: a publish failure is reported, and must not change the run's status. */
export async function publishRun(i: PublishInput, d: PublishDeps): Promise<PublishOutcome> {
  const rid = recorderRunId(i.arm, i.runId);
  try {
    await prepareDataClone(i, d);
    for (const role of PUBLISH_ORDER) {
      const code = await d.recordMain(buildRecordArgs(i, role), d.log);
      if (code !== 0) throw new Error(`record-run ${role} exited ${code}`);
      // With --once the recorder swallows a failed snapshot, so check that it wrote the role's verdict.
      if (!d.exists(join(i.dataDir, "runs", rid, role, "verdict.json")))
        throw new Error(`record-run ${role} wrote no snapshot`);
    }
    const runDir = join(i.dataDir, "runs", rid);
    await d.writeFile(join(runDir, "auto.json"), `${JSON.stringify(i.result, null, 2)}\n`);
    await d.commitAndPush(i.dataDir, `eval-data: ${rid} auto`, true, d.log);
    // The recorder's push helper logs and carries on when the push fails; confirm the remote has our commit.
    const head = (await d.git(i.dataDir, ["rev-parse", "HEAD"])).trim();
    const remote = (
      await d.git(i.dataDir, ["ls-remote", "origin", `refs/heads/${DATA_BRANCH}`], { auth: true })
    ).split(/\s+/)[0];
    if (!head || remote !== head)
      throw new Error(`${DATA_BRANCH} on the remote is not at ${head.slice(0, 7)}`);
    d.log(`published ${rid} to ${DATA_BRANCH}`);
    return { ok: true, recorderRunId: rid };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    d.log(`publish failed (the run's status is unchanged): ${error}`);
    return { ok: false, recorderRunId: rid, error };
  }
}

/** Result fields recording the outcome; `status` is never touched. */
export function withPublishOutcome(r: RunResult, o: PublishOutcome): RunResult {
  const { publishError: _drop, ...rest } = r;
  return {
    ...rest,
    published: o.ok,
    recorderRunId: o.recorderRunId,
    ...(o.error ? { publishError: o.error } : {}),
  };
}
