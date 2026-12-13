import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface LockInfo {
  pid: number;
  runId: string;
  startedAt: number;
}

export type LockDecision =
  | { action: "take" }
  | { action: "replace_stale"; stale: LockInfo }
  | { action: "refuse"; holder: LockInfo };

export function decideLock(
  existing: LockInfo | null,
  isAlive: (pid: number) => boolean,
): LockDecision {
  if (!existing) return { action: "take" };
  return isAlive(existing.pid)
    ? { action: "refuse", holder: existing }
    : { action: "replace_stale", stale: existing };
}

export function parseLock(text: string): LockInfo | null {
  try {
    const o = JSON.parse(text) as Partial<LockInfo>;
    return typeof o.pid === "number" &&
      typeof o.runId === "string" &&
      typeof o.startedAt === "number"
      ? { pid: o.pid, runId: o.runId, startedAt: o.startedAt }
      : null;
  } catch {
    return null;
  }
}

export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Takes run.lock or throws when another live run holds it. Returns a release function. */
export async function acquireLock(
  workDir: string,
  runId: string,
  now: number,
  isAlive = processAlive,
) {
  const path = join(workDir, "run.lock");
  const existing = parseLock(await readFile(path, "utf8").catch(() => ""));
  const d = decideLock(existing, isAlive);
  if (d.action === "refuse")
    throw new Error(`another run (${d.holder.runId}, pid ${d.holder.pid}) holds ${path}`);
  await writeFile(path, JSON.stringify({ pid: process.pid, runId, startedAt: now }));
  return () => rm(path, { force: true });
}
