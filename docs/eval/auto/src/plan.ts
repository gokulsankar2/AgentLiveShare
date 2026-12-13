import type { RunConfig } from "./config.ts";

/** Replace the prompt (the value after -p) so logs and dry runs never print prompt text. */
export function redactPromptArg(args: string[]): string[] {
  const i = args.indexOf("-p");
  if (i < 0 || i + 1 >= args.length) return args;
  const out = [...args];
  out[i + 1] = `<prompt: ${args[i + 1]?.length ?? 0} chars>`;
  return out;
}

/** `claude auth status` output: signed in with the standalone CLI? */
export function parseAuthStatus(text: string): boolean {
  try {
    const o = JSON.parse(text) as { loggedIn?: unknown };
    return o.loggedIn === true;
  } catch {
    return false;
  }
}

export const NOT_SIGNED_IN = "the standalone claude CLI is not signed in: run `claude auth login`";

export function destructivePlan(c: RunConfig): string[] {
  return [
    `Archive every branch of ${c.testRepo} that differs from the baseline under refs/archive/before-${c.runId}/`,
    `FORCE-PUSH staging and main of ${c.testRepo} back to the v0-baseline commit`,
    `DELETE every other branch of ${c.testRepo}, including agent-sync`,
    `git reset --hard both local clones under ${c.workDir}/clones and wipe both ALS state dirs`,
  ];
}
