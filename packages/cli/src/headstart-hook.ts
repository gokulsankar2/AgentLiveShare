import {
  clashContext,
  currentRequests,
  MAX_AGE_S,
  type Prepared,
  parseHookInput,
  prepareRequest,
  requestOwner,
  requestsContext,
  sameLogin,
  TEAM_CONFIG_PATH,
  withBranch,
} from "@als/core";
import { LOGIN_RE } from "./distill.js";
import {
  displayAddress,
  type FoundClash,
  findClashes,
  firstRequest,
  firstTime,
  type Git,
  gitIn,
  isTime,
  lookAgainAt,
  publish,
  push,
  pushAddress,
  readState,
  snapshot,
  staleBranches,
  WATCH,
  withOrigin,
  withScratch,
  withStates,
  writeKeepBoth,
  writeState,
} from "./headstart-git.js";
import type { HookIo } from "./hooks.js";

// What Head Start does inside a Claude Code session — docs/ARCHITECTURE.md §2.6:
// at the first request, after a push, and in the background while the agent
// works. What may leave is decided in @als/core (prepareRequest, withBranch).

/** Written by `als headstart on` in the clone's own git config. Without them the hooks do nothing. */
export const LOGIN_KEY = "headstart.login";
export const REMOTE_KEY = "headstart.remote";

const WHY_BLOCKED: Record<string, string> = {
  redactor_failed: "the check for secrets failed",
  custom: "a team redaction rule matched",
};
const WHY_SKIPPED = {
  private: "it says #private",
  too_long: "it's too long to check",
  not_a_request: "it doesn't read like a request",
};
/** Why a request isn't shared. Names rules, never what matched. */
export function reason(p: Exclude<Prepared, { kind: "share" }>): string {
  if (p.kind === "skip") return WHY_SKIPPED[p.why];
  const known = p.rules.map((r) => WHY_BLOCKED[r]).filter(Boolean);
  return known.length
    ? known.join(", ")
    : `it looks like it contains a secret (${p.rules.map((r) => (r === "credential_in_prose" ? "a password or key in words" : r)).join(", ")})`;
}

interface Session {
  git: Git;
  root: string;
  session: string;
  login: string;
  now: number;
}
interface Output {
  /** For the user. */
  said?: string | undefined;
  /** For the agent. */
  context?: string | undefined;
}

/** Never fails the prompt or the push, and always says what it did with a request. */
export async function headstartHook(io: HookIo, watching = false): Promise<number> {
  const input = parseHookInput((await io.stdin()) ?? "");
  const session = /^([0-9a-f]{8})-[0-9a-f-]+$/i.exec(input?.session_id ?? "")?.[1]?.toLowerCase();
  // The project the hook is installed in, not the folder the session has moved to.
  const root = io.env.CLAUDE_PROJECT_DIR ?? input?.cwd;
  if (!input || input.agent_id || !session || !root) return 0;
  const event = input.hook_event_name === "PostToolUse" ? "PostToolUse" : "UserPromptSubmit";
  // A push has a hook of its own, which the agent waits for.
  if (event === "PostToolUse" && isPush(input.tool_input?.command) === watching) return 0;
  const git = gitIn(root);
  const login = await git(["config", "--local", "--get", LOGIN_KEY]);
  if (!login || !LOGIN_RE.test(login)) return 0;

  const s = { git, root, session, login, now: (io.clock ?? Date.now)() };
  const onTool = watching ? whileWorking : afterPush;
  const { said, context } =
    event === "PostToolUse"
      ? await onTool(s, input.cwd ?? root).catch((): Output => ({}))
      : await atPrompt(s, input.prompt).catch(
          (): Output => ({ said: "ran into a problem and may not have shared this request" }),
        );
  if (said || context) {
    const forAgent = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
    io.stdout(
      `${JSON.stringify({
        ...(said ? { systemMessage: `Head Start ${said}.` } : {}),
        ...(context ? forAgent : {}),
      })}\n`,
    );
  }
  return 0;
}

/** `origin`'s address, if it is still the one the user agreed to share with. */
async function agreedOrigin(git: Git): Promise<string | undefined> {
  const address = await pushAddress(git);
  const agreed = await git(["config", "--local", "--get", REMOTE_KEY]);
  return address && address === agreed ? address : undefined;
}

/** The session's first request: show teammates' requests to the agent, and share this one. */
async function atPrompt(s: Session, prompt: unknown): Promise<Output> {
  const { git, root, session, login, now } = s;
  if (typeof prompt !== "string") return {};
  // Before the network and without team rules: most prompts end here.
  const early = prepareRequest({ prompt, login });
  if (early.kind === "skip" && early.why === "not_a_request") return {};
  if (!(await firstRequest(git, root, session, now))) return {};

  const address = await agreedOrigin(git);
  if (!address)
    return {
      said: "is off: origin's address has changed. Run `als headstart on` again if that's right",
    };
  const at = Math.floor(now / 1000);
  const result = await withOrigin(git, session, async (origin): Promise<Output> => {
    const list = await withStates(git, origin, currentRequests(origin.rows, login, at));
    const context = requestsContext(list, await staleBranches(git, origin));
    let said: string;
    if (!origin.config.ok) {
      said = `didn't share this request: the team's ${TEAM_CONFIG_PATH} is invalid (${origin.config.reason})`;
    } else {
      const p = prepareRequest({ prompt, login, config: origin.config.config });
      if (p.kind !== "share") said = `didn't share this request: ${reason(p)}`;
      else if (await publish(git, { login, session, payload: p.payload, at })) {
        await writeState(git, root, session, { at, payload: p.payload });
        said = `shared this request with everyone who can read ${displayAddress(address)}${p.masked ? ", personal details masked" : ""}${p.cut ? ", cut to its first part" : ""}`;
      } else said = "couldn't share this request: origin refused it or didn't answer";
    }
    const who = [...new Set(list.map((r) => r.login))].join(", ");
    if (who) said += `. Your agent was told what ${who} asked for`;

    const old = origin.rows
      .filter((r) => sameLogin(requestOwner(r.ref) ?? "", login) && at - r.at > MAX_AGE_S)
      .map((r) => `:${r.ref}`);
    if (old.length) await push(git, old);
    return { said, context };
  });
  return (
    result ?? {
      said: "couldn't fetch from origin, so it shared nothing and has no teammates' requests",
    }
  );
}

/** `git push`, also inside a longer command, but not `git stash push`. */
const isPush = (command: unknown): boolean =>
  typeof command === "string" && /\bgit\b(?:(?!\bstash\b)[^|;&\n])*\bpush\b/.test(command);

interface Here {
  /** The working tree's top folder. */
  top: string;
  branch: string;
  tip: string;
}
/**
 * The branch and commit the session is on. It may be in another worktree of
 * the project; undefined when it is in another repository, on no branch, or
 * when `origin` isn't the one agreed on.
 */
async function whereIs(git: Git, cwd: string): Promise<Here | undefined> {
  const here = gitIn(cwd);
  const folder = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if ((await here(folder)) !== (await git(folder))) return undefined;
  const top = await here(["rev-parse", "--show-toplevel"]);
  const branch = await here(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const tip = await here(["rev-parse", "--verify", "--quiet", "HEAD"]);
  return top && branch && tip && (await agreedOrigin(git)) ? { top, branch, tip } : undefined;
}

/** An agent that was told this recently hasn't had the time to act on it. */
const JUST_NOW_MS = 30_000;

/**
 * Those the agent wasn't told about at this point before: one that decided to
 * leave it isn't asked again. The watch and the push check often find the same
 * thing at the same moment, and then only one of them speaks.
 */
async function news(s: Session, when: "working" | "pushed", clashes: FoundClash[]) {
  const first = await Promise.all(
    clashes.map(({ id }) =>
      firstTime(
        s.git,
        s.root,
        s.session,
        `${when} ${id}`,
        when === "working"
          ? { what: `pushed ${id}`, withinMs: Number.POSITIVE_INFINITY }
          : { what: `working ${id}`, withinMs: JUST_NOW_MS },
      ),
    ),
  );
  return clashes.filter((_c, i) => first[i]);
}

/** What the agent is told about them, with a merge command that settles the simple conflicts. */
async function tell(s: Session, when: "working" | "pushed", clashes: FoundClash[]) {
  const files = clashes.filter((c) => c.keepBoth).flatMap((c) => c.conflicts);
  const attributes = await writeKeepBoth(s.git, s.root, s.session, files).catch(() => undefined);
  return clashContext(clashes, when, attributes);
}

/** After a push: say where the work is, and tell the agent if it breaks with newer work on origin. */
async function afterPush(s: Session, cwd: string): Promise<Output> {
  const { git, root, session, login, now } = s;
  const here = await whereIs(git, cwd);
  if (!here) return {};
  const result = await withOrigin(git, session, async (origin): Promise<Output> => {
    // Origin doesn't have it: refused, or something else was pushed.
    if (origin.heads.get(here.branch) !== here.tip) return {};
    const state = (await readState(git, root, session)) ?? {};
    const payload =
      state.payload && origin.config.ok
        ? withBranch(state.payload, { branch: here.branch, tip: here.tip }, origin.config.config)
        : undefined;
    const [clashes = []] = await Promise.all([
      withScratch(git, root, session, (env) =>
        findClashes(here.top, origin, here, Math.floor(now / 1000), env),
      ),
      payload && state.at !== undefined
        ? publish(git, { login, session, payload, at: state.at })
        : undefined,
    ]);
    if (payload) await writeState(git, root, session, { ...state, payload });
    const found = await news(s, "pushed", clashes);
    if (!found.length) return {};
    const where = found.map((c) => `origin/${c.branch}`).join(" and ");
    return {
      said: `found newer work on ${where} that breaks with what was just pushed. Your agent was told`,
      context: await tell(s, "pushed", found),
    };
  });
  return result ?? {};
}

const SOON_MS = 10_000;
const LATER_MS = 60_000;
/** Teammates who asked for something this recently may push any moment. */
const ACTIVE_S = 2 * 3600;

/**
 * In the background, after whatever may have changed files: tell the agent as
 * soon as teammates push something that breaks with its work, committed or
 * not. The sooner it knows, the less it has to do again.
 */
async function whileWorking(s: Session, cwd: string): Promise<Output> {
  const { git, root, session, login, now } = s;
  if (!(await isTime(git, root, session, now))) return {};
  // Without a request there's no work yet.
  if (!(await readState(git, root, session))) return {};
  const here = await whereIs(git, cwd);
  if (!here) return {};
  const started = Date.now();
  const nowS = Math.floor(now / 1000);
  const as = `${session}${WATCH}`;
  const found = await withScratch(git, root, as, async (env) => {
    // Also when this fails or is cut off: never look without a pause.
    await lookAgainAt(git, root, session, now + LATER_MS);
    return withOrigin(git, as, async (origin) => {
      const active = currentRequests(origin.rows, login, nowS).some((r) => r.age < ACTIVE_S);
      const mine = await snapshot(here.top, env);
      const clashes = mine
        ? await findClashes(here.top, origin, { ...here, tip: mine }, nowS, env)
        : [];
      const pause = Math.max(active ? SOON_MS : LATER_MS, 10 * (Date.now() - started));
      await lookAgainAt(git, root, session, now + pause);
      return clashes;
    });
  });
  // The agent went on meanwhile, and may have merged it by now.
  const merged = await Promise.all(
    (found ?? []).map((c) => gitIn(here.top)(["merge-base", "--is-ancestor", c.tip, "HEAD"])),
  );
  const open = await news(
    s,
    "working",
    (found ?? []).filter((_c, i) => merged[i] === undefined),
  );
  return open.length ? { context: await tell(s, "working", open) } : {};
}
