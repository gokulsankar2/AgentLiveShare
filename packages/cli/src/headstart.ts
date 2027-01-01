import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  HEADSTART_MARKER,
  installHeadStartHook,
  MAX_REQUEST_CHARS,
  prepareRequest,
  REQUEST_REF,
  requestOwner,
  sameLogin,
  shellQuote,
  TEAM_CONFIG_PATH,
  uninstallHooks,
  WATCH_FLAG,
} from "@als/core";
import { LOGIN_RE, resolveLogin } from "./distill.js";
import { displayAddress, type Git, gitIn, push, pushAddress, withOrigin } from "./headstart-git.js";
import { headstartHook, LOGIN_KEY, REMOTE_KEY, reason } from "./headstart-hook.js";
import { alsScriptPath, type HookIo, hookIo } from "./hooks.js";

// `als headstart` — docs/ARCHITECTURE.md §2.6. Shows teammates' requests to
// this session's agent at its first request, shares this one, and after a push
// checks it against teammates' newest work, with git alone. This file turns it
// on and off; the hooks are in headstart-hook.ts, the git in headstart-git.ts.

export const HEADSTART_USAGE = `Usage: als headstart on [--login <login>] [--repo-root <dir>]
       als headstart off [--repo-root <dir>]
       als headstart preview [<request>] [--repo-root <dir>]

Head Start tells your coding agent what teammates just asked theirs to do, before it writes its first line,
and shares your requests with them the same way: the first request of each Claude Code session. While your
agent works, it is told as soon as teammates push something that breaks with its code.

  on        Turn it on for this repository, on this machine
  off       Turn it off, and delete what you shared from origin
  preview   Print exactly what would be shared for a request (or stdin). Sends nothing

A request with a password or key in it is never shared. Add #private to keep any other one to yourself.
`;

/** `als headstart on|off|preview`, and the hook itself. */
export async function headstartCommand(argv: string[], io: HookIo = hookIo): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === HEADSTART_MARKER) return headstartHook(io, rest.includes(WATCH_FLAG));
  let values: { login?: string; "repo-root"?: string; script?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: sub === "preview",
      options: {
        login: { type: "string" },
        "repo-root": { type: "string" },
        script: { type: "string" },
      },
    }));
  } catch {
    io.stderr(HEADSTART_USAGE);
    return 2;
  }
  const start = values["repo-root"] ? resolve(values["repo-root"]) : process.cwd();
  const root = await gitIn(start)(["rev-parse", "--show-toplevel"]);
  const say = (s: string) => io.stderr(`als headstart: ${s}\n`);
  if (!["on", "off", "preview"].includes(sub ?? "")) {
    io.stderr(HEADSTART_USAGE);
    return 2;
  }
  if (!root) {
    say("not in a git repository");
    return 1;
  }
  const git = gitIn(root);
  try {
    if (sub === "on") return await turnOn(git, root, values, io, say);
    if (sub === "off") return await turnOff(git, root, say);
    return await preview(git, positionals, io, say);
  } catch (err) {
    say(err instanceof Error && err.name === "HooksSettingsError" ? err.message : "failed");
    return 1;
  }
}

async function turnOn(
  git: Git,
  root: string,
  values: { login?: string; script?: string },
  io: HookIo,
  say: (s: string) => void,
): Promise<number> {
  const address = await pushAddress(git);
  if (!address) {
    say('this repository has no remote named "origin"');
    return 1;
  }
  const login = resolveLogin(values.login, io);
  if (!login || !LOGIN_RE.test(login)) {
    say("needs your GitHub login: pass --login <login>");
    return 2;
  }
  const script = values.script ? resolve(values.script) : alsScriptPath();
  if (!existsSync(script)) {
    say(`${script} doesn't exist; build the CLI first (pnpm typecheck)`);
    return 1;
  }
  const command = `${["node", script].map(shellQuote).join(" ")} headstart ${HEADSTART_MARKER}`;
  const path = await installHeadStartHook(root, command);
  const saved =
    (await git(["config", "--local", LOGIN_KEY, login])) !== undefined &&
    (await git(["config", "--local", REMOTE_KEY, address])) !== undefined;
  if (!saved) {
    say("couldn't write to this repository's git config, so it stays off");
    return 1;
  }
  say(`on for ${displayAddress(address)}, as ${login}. The hooks are in ${path}.`);
  io.stderr(`
From now on, the first request of each Claude Code session here is shared as you typed it, up to ${MAX_REQUEST_CHARS} characters.
- Who can read it: everyone who can read this repository. If it's public, that's everyone.
- Not shared: a request with a password or key in it, code blocks, pasted text, and any request with #private in it.
- The check for secrets knows common formats. It can miss one written in an unusual way.
- Once you push, the name of your branch and its newest commit are added to it.
- Code that you haven't pushed never leaves this machine. While your agent works, it is compared here with what teammates push.
- When teammates' work breaks with your agent's, it is told to merge theirs, also a branch nobody has reviewed yet, and will usually run its tests. Only turn this on if you trust everyone who can push here.
- The request is deleted after a day, or with \`als headstart off\`. GitHub may keep a deleted copy for a while.
See what would be shared: als headstart preview "your request"
`);
  if ((await git(["check-ignore", ".claude/settings.local.json"])) === undefined)
    say(
      "warning: .claude/settings.local.json isn't gitignored here. It holds a path that only works on this machine, so don't commit it.",
    );
  return 0;
}

async function turnOff(git: Git, root: string, say: (s: string) => void): Promise<number> {
  const login = await git(["config", "--local", "--get", LOGIN_KEY]);
  const agreed = await git(["config", "--local", "--get", REMOTE_KEY]);
  // Off first: whatever happens to the network after this, nothing more is shared.
  await git(["config", "--local", "--remove-section", "headstart"]);
  await uninstallHooks(root, HEADSTART_MARKER);
  if (!login || !LOGIN_RE.test(login)) {
    say("off. It wasn't on here, so there is nothing to delete");
    return 0;
  }
  const same = agreed !== undefined && agreed === (await pushAddress(git));
  const listed = same ? await git(["ls-remote", "origin", `${REQUEST_REF}/*`]) : undefined;
  const mine = (listed ?? "")
    .split("\n")
    .map((l) => l.split("\t")[1] ?? "")
    .filter((ref) => sameLogin(requestOwner(ref) ?? "", login));
  const deleted =
    listed !== undefined &&
    (!mine.length ||
      (await push(
        git,
        mine.map((r) => `:${r}`),
      )) !== undefined);
  if (!deleted) {
    say(
      `off, but couldn't delete what you shared from origin. To see it: git ls-remote origin '${REQUEST_REF}/${login}/*'`,
    );
    return 1;
  }
  say(`off. Deleted ${mine.length} shared request${mine.length === 1 ? "" : "s"} from origin`);
  return 0;
}

async function preview(
  git: Git,
  positionals: string[],
  io: HookIo,
  say: (s: string) => void,
): Promise<number> {
  const prompt = positionals.length ? positionals.join(" ") : await io.stdin();
  if (!prompt) {
    io.stderr(HEADSTART_USAGE);
    return 2;
  }
  const login = (await git(["config", "--local", "--get", LOGIN_KEY])) ?? "you";
  const config = await withOrigin(git, "preview", async (origin) => origin.config);
  if (!config) say("couldn't reach origin, so team redaction rules aren't applied here");
  if (config && !config.ok) {
    say(`nothing would be shared: the team's ${TEAM_CONFIG_PATH} is invalid`);
    return 1;
  }
  const p = prepareRequest({
    prompt,
    login,
    config: config?.ok ? config.config : {},
  });
  if (p.kind !== "share") {
    say(`this wouldn't be shared: ${reason(p)}`);
    return 1;
  }
  io.stdout(`${JSON.parse(p.payload).request}\n`);
  return 0;
}
