/** What run-scenario.ts and run-landing.ts share: start checks, the reset, the daemons and the signals. */
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { nodeVersionOk } from "../../start-run.mjs";
import {
  buildDaemonArgs,
  missingBinaries,
  resolveBinaries,
  writeRoleConfigs,
} from "./als-config.ts";
import type { RunConfig } from "./config.ts";
import { type DaemonHandle, startDaemon } from "./daemon.ts";
import { checkTestRepo } from "./guard.ts";
import type { Role, SessionHandle } from "./orchestrate.ts";
import { NOT_SIGNED_IN, parseAuthStatus } from "./plan.ts";
import { ensureClone, preflightBoth, resetClone, resetRemote, wipeState } from "./reset.ts";
import { cleanSessionEnv } from "./session.ts";

const execFileP = promisify(execFile);
export const ROLES = ["first", "second"] as const;

const stamp = () => new Date().toLocaleTimeString("en-GB");
export const log = (m: string) => console.log(`[${stamp()}] ${m}`);

export async function confirm(c: RunConfig): Promise<boolean> {
  if (c.yes) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Type "yes" to continue: ');
  rl.close();
  return answer.trim() === "yes";
}

/** The test repo, the Node version and the built binaries. Prints what's wrong and returns null. */
export function checkStart(testRepo: string) {
  const repoCheck = checkTestRepo(testRepo);
  if (!repoCheck.ok) {
    console.error(`refusing: ${repoCheck.reason}`);
    return null;
  }
  if (!nodeVersionOk(process.versions.node)) {
    console.error(`Node ${process.versions.node} is too old; need >= 22.12`);
    return null;
  }
  const bins = resolveBinaries();
  if (missingBinaries(bins).length) {
    console.error(`missing ${missingBinaries(bins).join(", ")}: run pnpm typecheck first`);
    return null;
  }
  return bins;
}

/** The GitHub token, once both `claude` and `gh` are signed in. Prints what's wrong and returns null. */
export async function checkSignedIn(): Promise<string | null> {
  // Auth. The claude CLI is checked with the cleaned env so an API key cannot mask a missing login.
  const auth = await execFileP("claude", ["auth", "status"], {
    env: cleanSessionEnv(process.env),
  }).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? "",
  );
  if (!parseAuthStatus(auth)) {
    console.error(NOT_SIGNED_IN);
    return null;
  }
  const token =
    (await execFileP("gh", ["auth", "token"]).then(
      (r) => r.stdout.trim(),
      () => "",
    )) || "";
  if (!token) {
    console.error("gh is not signed in: run `gh auth login`");
    return null;
  }
  return token;
}

/** Clones, resets the remote and both clones, writes each role's hook and MCP config, and preflights. */
export async function prepareRoles(o: {
  config: RunConfig;
  runDir: string;
  bins: ReturnType<typeof resolveBinaries>;
  stateDir: (r: Role) => string;
}) {
  const { config, runDir, bins, stateDir } = o;
  const clones = {} as Record<Role, string>;
  for (const r of ROLES)
    clones[r] = await ensureClone({
      role: r,
      workDir: config.workDir,
      testRepo: config.testRepo,
      log,
    });
  await resetRemote({
    clone: clones.first,
    workDir: config.workDir,
    testRepo: config.testRepo,
    runId: config.runId,
    dryRun: false,
    log,
  });
  const cfgPaths = {} as Record<Role, { settingsPath: string; mcpPath: string }>;
  for (const r of ROLES) {
    await resetClone(clones[r], false, log);
    await wipeState(stateDir(r), config.workDir);
    cfgPaths[r] = await writeRoleConfigs({
      arm: config.arm,
      runDir,
      role: r,
      node: process.execPath,
      alsJs: bins.alsJs,
      mcpJs: bins.mcpJs,
      planToolJs: bins.planToolJs,
      stateDir: stateDir(r),
      clone: clones[r],
    });
  }
  if (
    !(await preflightBoth(
      ROLES.map((r) => clones[r]),
      log,
    ))
  )
    throw new Error("recorder preflight failed after reset");
  return { clones, cfgPaths };
}

/** One daemon per developer in the als arm, none otherwise. Fills `daemons` as they start, so they can be stopped. */
export async function startDaemons(o: {
  config: RunConfig;
  alsJs: string;
  clones: Record<Role, string>;
  stateDir: (r: Role) => string;
  projectsDir: string;
  sessionIds: Record<Role, string>;
  token: string;
  daemons: Partial<Record<Role, DaemonHandle>>;
}) {
  for (const r of o.config.arm === "als" ? ROLES : []) {
    o.daemons[r] = await startDaemon({
      args: buildDaemonArgs({
        alsJs: o.alsJs,
        testRepo: o.config.testRepo,
        login: o.config.logins[r],
        clone: o.clones[r],
        stateDir: o.stateDir(r),
        projectsDir: o.projectsDir,
        sessionId: o.sessionIds[r],
      }),
      token: o.token,
    });
    log(`${r} daemon is syncing`);
  }
}

/**
 * Sessions run in their own process groups (detached), so a Ctrl-C in this terminal would leave them running and
 * spending. The first SIGINT/SIGTERM stops every session (the run then fails closed and stops the daemons); a second
 * one exits at once.
 */
export function onStopSignals(handles: ReadonlySet<SessionHandle>) {
  let signal: NodeJS.Signals | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (signal) process.exit(130);
    signal = sig;
    log(`${sig}: stopping every session (send it again to exit at once)`);
    for (const h of handles) h.stop({ kind: "exit_error", detail: `interrupted by ${sig}` });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    signal: () => signal,
    dispose: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    },
  };
}
