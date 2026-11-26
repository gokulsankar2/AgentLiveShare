import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { AuthError, EmptyRepositoryError, GitHubTransport, parseGitHubRemote } from "./github.js";
import { Poller } from "./poller.js";
import { Publisher, type Rendered } from "./publisher.js";
import {
  agentPath,
  gitBlobSha,
  PushForbiddenError,
  RateLimitedError,
  TransportUnavailableError,
} from "./transport.js";

// docs/ARCHITECTURE.md §2.4 (GitHub implementation). An in-process fake of
// the handful of REST endpoints the transport uses, plugged in as Octokit's
// fetch, so these tests exercise real Octokit request building and status
// handling without touching the network.

const T0 = Date.parse("2026-11-20T10:00:00Z");
const TOKEN = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"; // not a real token
const AGENT = "alice--7f3a9c1e";

type Files = Map<string, { sha: string; size: number }>;
interface Canned {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

class FakeGitHub {
  readonly blobs = new Map<string, string>();
  readonly trees = new Map<string, Files>(); // tree sha → files
  readonly commits = new Map<string, { tree: string; parents: string[] }>();
  branchHead: string | undefined;
  repoExists = true;
  emptyRepo = false;
  remaining = 4999;
  readonly requests: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: unknown;
  }[] = [];
  /** Responses to return instead of the real handler, in order. `"network"` makes fetch reject. */
  readonly queue: (Canned | "network")[] = [];
  private n = 0;

  constructor(private readonly now: () => number = () => T0) {}

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method, url: url.pathname + url.search, headers, body });
    const canned = this.queue.shift();
    if (canned === "network") throw new TypeError("fetch failed");
    const res = canned ?? this.route(method, url.pathname, headers, body);
    return new Response(res.status === 304 ? null : JSON.stringify(res.body ?? {}), {
      status: res.status,
      headers: {
        "content-type": "application/json",
        date: new Date(this.now()).toUTCString(),
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": String(this.remaining),
        "x-ratelimit-reset": String(Math.floor((T0 + 3_600_000) / 1000)),
        ...res.headers,
      },
    });
  };

  private sha(kind: string): string {
    return createHash("sha1")
      .update(`${kind} ${this.n++}`)
      .digest("hex");
  }

  private filesAt(commit: string | undefined): Files {
    if (!commit) return new Map();
    return new Map(this.trees.get(this.commits.get(commit)?.tree ?? "") ?? []);
  }

  private commitFiles(files: Files, parents: string[]): string {
    const tree = this.sha("tree");
    this.trees.set(tree, files);
    const commit = this.sha("commit");
    this.commits.set(commit, { tree, parents });
    return commit;
  }

  /** Current content of a path on the branch (for assertions). */
  read(path: string): string | undefined {
    const f = this.filesAt(this.branchHead).get(path);
    return f && this.blobs.get(f.sha);
  }

  private route(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Record<string, unknown> | undefined,
  ): Canned {
    const base = "/repos/acme/widgets";
    if (!this.repoExists) return { status: 404, body: { message: "Not Found" } };
    if (method === "GET" && path === base)
      return { status: 200, body: { full_name: "acme/widgets" } };
    const tail = path.startsWith(base) ? path.slice(base.length) : "";

    if (method === "GET" && tail === "/git/ref/heads/agent-sync") {
      if (!this.branchHead) return { status: 404, body: { message: "Not Found" } };
      const etag = `W/"${this.branchHead}"`;
      if (headers["if-none-match"] === etag) return { status: 304, headers: { etag } };
      return { status: 200, headers: { etag }, body: { object: { sha: this.branchHead } } };
    }
    const tree = /^\/git\/trees\/([0-9a-f]+)$/.exec(tail);
    if (method === "GET" && tree) {
      const files = this.filesAt(tree[1]);
      const entries = [...files].map(([p, f]) => ({
        path: p,
        type: "blob",
        sha: f.sha,
        size: f.size,
      }));
      entries.push({ path: ".agents", type: "tree", sha: "0".repeat(40), size: 0 });
      return { status: 200, body: { tree: entries, truncated: false } };
    }
    const blob = /^\/git\/blobs\/([0-9a-f]+)$/.exec(tail);
    if (method === "GET" && blob) {
      const content = this.blobs.get(blob[1] as string);
      if (content === undefined) return { status: 404, body: { message: "Not Found" } };
      return {
        status: 200,
        body: { encoding: "base64", content: Buffer.from(content).toString("base64") },
      };
    }
    if (method === "PUT" && tail.startsWith("/contents/")) {
      const file = decodeURIComponent(tail.slice("/contents/".length));
      if (body?.branch !== "agent-sync" || !this.branchHead) {
        return { status: 404, body: { message: "Branch agent-sync not found" } };
      }
      const files = this.filesAt(this.branchHead);
      const current = files.get(file);
      if (current && !body.sha)
        return { status: 422, body: { message: '"sha" wasn\'t supplied.' } };
      if (current && body.sha !== current.sha) {
        return { status: 409, body: { message: `${file} does not match ${body.sha}` } };
      }
      if (!current && body.sha) return { status: 422, body: { message: "sha does not match" } };
      const content = Buffer.from(String(body.content), "base64").toString("utf8");
      const sha = gitBlobSha(content);
      this.blobs.set(sha, content);
      files.set(file, { sha, size: Buffer.byteLength(content) });
      this.branchHead = this.commitFiles(files, [this.branchHead]);
      return { status: current ? 200 : 201, body: { content: { sha, path: file } } };
    }
    if (method === "DELETE" && tail.startsWith("/contents/")) {
      const file = decodeURIComponent(tail.slice("/contents/".length));
      const files = this.filesAt(this.branchHead);
      const current = files.get(file);
      if (!current) return { status: 404, body: { message: "Not Found" } };
      if (body?.sha !== current.sha)
        return { status: 409, body: { message: "sha does not match" } };
      files.delete(file);
      this.branchHead = this.commitFiles(files, [this.branchHead as string]);
      return { status: 200, body: { commit: {} } };
    }
    if (method === "POST" && tail === "/git/trees") {
      if (this.emptyRepo) return { status: 409, body: { message: "Git Repository is empty." } };
      const files: Files = new Map();
      for (const t of (body?.tree ?? []) as { path: string; content: string }[]) {
        const sha = gitBlobSha(t.content);
        this.blobs.set(sha, t.content);
        files.set(t.path, { sha, size: Buffer.byteLength(t.content) });
      }
      const sha = this.sha("tree");
      this.trees.set(sha, files);
      return { status: 201, body: { sha } };
    }
    if (method === "POST" && tail === "/git/commits") {
      const sha = this.sha("commit");
      this.commits.set(sha, {
        tree: String(body?.tree),
        parents: (body?.parents ?? []) as string[],
      });
      return { status: 201, body: { sha } };
    }
    if (method === "POST" && tail === "/git/refs") {
      if (this.branchHead) return { status: 422, body: { message: "Reference already exists" } };
      this.branchHead = String(body?.sha);
      return { status: 201, body: { ref: body?.ref } };
    }
    return { status: 404, body: { message: `no route for ${method} ${path}` } };
  }
}

function transport(gh: FakeGitHub, clock = () => T0) {
  return new GitHubTransport({
    owner: "acme",
    repo: "widgets",
    token: TOKEN,
    fetch: gh.fetch,
    clock,
  });
}

const card = (seq: number, intent = "Working"): AgentCard => ({
  v: 1,
  agentId: AGENT,
  owner: { login: "alice" },
  tool: "claude-code",
  seq,
  updatedAt: new Date(T0).toISOString(),
  status: "active",
  git: { branch: "main", head: "abc1234" },
  intent,
  summary: "",
  tasks: [],
  files: { modified: [], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
});

describe("sync: GitHub transport — reads", () => {
  it("returns an empty index while the sync branch doesn't exist", async () => {
    const gh = new FakeGitHub();
    const r = await transport(gh).readIndex();
    expect(r).toEqual({ etag: "", headSha: "", files: [], serverDate: T0 });
  });

  it("lists .agents/ blobs with sizes, and returns notModified (304) for the same etag", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    await t.writeFile(agentPath(AGENT), JSON.stringify(card(1)));
    const first = await t.readIndex();
    if (first.notModified) throw new Error("expected index");
    expect(first.files.map((f) => f.path).sort()).toEqual([
      ".agents/sessions/README.md",
      agentPath(AGENT),
    ]);
    expect(first.files.find((f) => f.path === agentPath(AGENT))?.size).toBe(
      JSON.stringify(card(1)).length,
    );
    const again = await t.readIndex(first.etag);
    expect(again).toEqual({ notModified: true, serverDate: T0 });
    const sent = gh.requests.filter((r) => r.url.endsWith("/git/ref/heads/agent-sync")).at(-1);
    expect(sent?.headers["if-none-match"]).toBe(first.etag);
  });

  it("decodes blobs as UTF-8", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    const w = await t.writeFile(agentPath(AGENT), '{"intent":"café ✓"}');
    if (!("blobSha" in w)) throw new Error("expected write");
    expect(await t.readBlob(w.blobSha)).toBe('{"intent":"café ✓"}');
  });

  it("tracks rate-limit headers", async () => {
    const gh = new FakeGitHub();
    gh.remaining = 321;
    const t = transport(gh);
    await t.readIndex();
    expect(t.rateLimit()).toEqual({ remaining: 321, limit: 5000, resetAt: T0 + 3_600_000 });
  });
});

describe("sync: GitHub transport — writes", () => {
  it("creates the orphan sync branch on the first write", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    await t.readIndex(); // sees no branch
    const w = await t.writeFile(agentPath(AGENT), JSON.stringify(card(1)));
    expect("blobSha" in w).toBe(true);
    const commit = gh.requests.find((r) => r.url.endsWith("/git/commits"));
    expect(commit?.body).toMatchObject({ parents: [] }); // no shared history with main
    expect(gh.read(agentPath(AGENT))).toBe(JSON.stringify(card(1)));
  });

  it("creates the branch even when the write comes before any read", async () => {
    const gh = new FakeGitHub();
    const w = await transport(gh).writeFile(agentPath(AGENT), "{}");
    expect("blobSha" in w).toBe(true);
  });

  it("tolerates losing the branch-creation race", async () => {
    const gh = new FakeGitHub();
    const a = transport(gh);
    const b = transport(gh);
    await a.readIndex();
    await b.readIndex();
    await a.writeFile(agentPath(AGENT), "{}");
    const w = await b.writeFile(agentPath("bob--0badc0de"), "{}");
    expect("blobSha" in w).toBe(true);
  });

  it("keeps slashes in the contents path and sends the token only as a header", async () => {
    const gh = new FakeGitHub();
    await transport(gh).writeFile(agentPath(AGENT), "{}");
    const put = gh.requests.find((r) => r.method === "PUT");
    expect(put?.url).toBe(`/repos/acme/widgets/contents/.agents/sessions/${AGENT}.json`);
    expect(put?.headers.authorization).toBe(`token ${TOKEN}`);
    expect(put?.body).toMatchObject({ branch: "agent-sync" });
    expect(JSON.stringify(gh.requests.map((r) => [r.url, r.body]))).not.toContain(TOKEN);
  });

  it("reports a conflict on a stale sha (409) or a missing sha (422)", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    const w1 = await t.writeFile(agentPath(AGENT), "1");
    if (!("blobSha" in w1)) throw new Error("expected write");
    expect(await t.writeFile(agentPath(AGENT), "2")).toEqual({ conflict: true });
    expect(await t.writeFile(agentPath(AGENT), "2", "f".repeat(40))).toEqual({ conflict: true });
    expect(await t.writeFile(agentPath(AGENT), "2", w1.blobSha)).toHaveProperty("blobSha");
  });

  it("explains an empty repository instead of failing obscurely", async () => {
    const gh = new FakeGitHub();
    gh.emptyRepo = true;
    await expect(transport(gh).writeFile(agentPath(AGENT), "{}")).rejects.toBeInstanceOf(
      EmptyRepositoryError,
    );
  });
});

describe("sync: GitHub transport — deletes (GC)", () => {
  it("deletes with the blob sha as CAS guard; a changed file conflicts, a missing one counts as deleted", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    const w = await t.writeFile(agentPath(AGENT), "1");
    if (!("blobSha" in w)) throw new Error("expected write");
    expect(await t.deleteFile(agentPath(AGENT), "f".repeat(40))).toEqual({ conflict: true });
    expect(await t.deleteFile(agentPath(AGENT), w.blobSha)).toEqual({ deleted: true });
    expect(gh.read(agentPath(AGENT))).toBeUndefined();
    expect(await t.deleteFile(agentPath(AGENT), w.blobSha)).toEqual({ deleted: true });
    const del = gh.requests.find((r) => r.method === "DELETE");
    expect(del?.url).toBe(`/repos/acme/widgets/contents/.agents/sessions/${AGENT}.json`);
    expect(del?.body).toMatchObject({ sha: "f".repeat(40), branch: "agent-sync" });
  });
});

describe("sync: GitHub transport — Nov 2026 review fixes", () => {
  it("a 404 on delete counts as deleted only when the file is really gone", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    const w = await t.writeFile(agentPath(AGENT), "1");
    if (!("blobSha" in w)) throw new Error("expected write");
    // Still listed: a 404 here means the token can't delete it.
    gh.queue.push({ status: 404, body: { message: "Not Found" } });
    await expect(t.deleteFile(agentPath(AGENT), w.blobSha)).rejects.toBeInstanceOf(
      PushForbiddenError,
    );
    expect(gh.read(agentPath(AGENT))).toBe("1");
  });

  it("times out a stalled request as TransportUnavailableError", async () => {
    const stalled: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const t = new GitHubTransport({
      owner: "acme",
      repo: "widgets",
      token: TOKEN,
      fetch: stalled,
      requestTimeoutMs: 30,
    });
    await expect(t.readIndex()).rejects.toBeInstanceOf(TransportUnavailableError);
    await expect(t.writeFile(agentPath(AGENT), "{}")).rejects.toBeInstanceOf(
      TransportUnavailableError,
    );
  });
});

describe("sync: GitHub transport — error mapping", () => {
  const reset = String(Math.floor((T0 + 90_000) / 1000));

  it.each([
    [
      "primary limit (403, remaining 0)",
      { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } },
      90_000,
    ],
    ["secondary limit with retry-after", { status: 403, headers: { "retry-after": "30" } }, 30_000],
    ["429 with no headers", { status: 429 }, 60_000],
    [
      "secondary limit by message",
      { status: 403, body: { message: "You have exceeded a secondary rate limit." } },
      60_000,
    ],
  ])("maps %s to RateLimitedError", async (_name, canned, wait) => {
    const gh = new FakeGitHub();
    gh.queue.push(canned);
    const err = await transport(gh)
      .readIndex()
      .catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBe(wait);
  });

  it("maps a 403 on write to read-only, and 401 to an auth error", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    await t.writeFile(agentPath(AGENT), "{}");
    gh.queue.push({ status: 403, body: { message: "Resource not accessible by integration" } });
    await expect(t.writeFile(agentPath(AGENT), "x", "a".repeat(40))).rejects.toBeInstanceOf(
      PushForbiddenError,
    );
    gh.queue.push({ status: 401, body: { message: "Bad credentials" } });
    await expect(t.readIndex()).rejects.toBeInstanceOf(AuthError);
  });

  it("maps 5xx and network failures to TransportUnavailableError", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    gh.queue.push({ status: 502 });
    await expect(t.readIndex()).rejects.toBeInstanceOf(TransportUnavailableError);
    gh.queue.push("network");
    await expect(t.readIndex()).rejects.toBeInstanceOf(TransportUnavailableError);
  });

  it("tells a missing branch from a missing (or private) repository", async () => {
    const gh = new FakeGitHub();
    gh.repoExists = false;
    await expect(transport(gh).readIndex()).rejects.toBeInstanceOf(AuthError);
  });

  it("never puts the token in an error message", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    for (const canned of [{ status: 401 }, { status: 500 }, "network" as const, { status: 418 }]) {
      gh.queue.push(canned);
      const err = await t.readIndex().catch((e: unknown) => e);
      expect(String(err)).not.toContain(TOKEN);
      expect(JSON.stringify(err)).not.toContain(TOKEN);
    }
  });
});

describe("sync: GitHub transport — end to end with the daemon pieces", () => {
  it("a publisher and a teammate's poller converge through the REST API", async () => {
    let now = T0;
    const gh = new FakeGitHub(() => now);
    const state = { intent: "Add refresh-token rotation" };
    const render = (seq: number, at: Date): Rendered => {
      const c = { ...card(seq, state.intent), updatedAt: at.toISOString() };
      return { ok: true, card: c, json: JSON.stringify(c) };
    };
    const publisher = new Publisher({
      transport: transport(gh, () => now),
      agentId: AGENT,
      render,
      clock: () => now,
      sleep: async () => {},
    });
    const poller = new Poller({ transport: transport(gh, () => now), clock: () => now });

    expect(await publisher.tick()).toMatchObject({ pushed: true, seq: 0 });
    await poller.poll();
    expect(poller.view.agents[AGENT]?.card.intent).toBe("Add refresh-token rotation");

    now += 30_000;
    state.intent = "Fix the clock-skew tests";
    publisher.mark("HIGH", now - 10_000);
    expect(await publisher.tick()).toMatchObject({ pushed: true, seq: 1 });
    expect(await poller.poll()).toMatchObject({ changed: true, updated: [AGENT] });
    expect(poller.view.agents[AGENT]?.card).toMatchObject({
      seq: 1,
      intent: "Fix the clock-skew tests",
    });
    expect(await poller.poll()).toMatchObject({ changed: false }); // 304
  });

  it("the poller rejects an oversized blob from its tree size, without downloading it", async () => {
    const gh = new FakeGitHub();
    const t = transport(gh);
    await t.writeFile(agentPath(AGENT), "x".repeat(10_000));
    const poller = new Poller({ transport: t, clock: () => T0 });
    expect(await poller.poll()).toMatchObject({ rejected: { too_large: 1 } });
    expect(gh.requests.some((r) => r.url.includes("/git/blobs/"))).toBe(false);
  });
});

describe("sync: repoId from the origin remote", () => {
  it.each([
    ["https://github.com/Acme/Widgets.git", "Acme", "Widgets"],
    ["https://github.com/acme/widgets", "acme", "widgets"],
    ["https://x-access-token:abc@github.com/acme/widgets.git", "acme", "widgets"],
    ["git@github.com:acme/widgets.git", "acme", "widgets"],
    ["ssh://git@github.com/acme/widgets", "acme", "widgets"],
    ["ssh://git@github.com:22/acme/my.repo.git/", "acme", "my.repo"],
  ])("parses %s", (url, owner, repo) => {
    expect(parseGitHubRemote(url)).toEqual({
      owner,
      repo,
      repoId: `github.com/${owner}/${repo}`.toLowerCase(),
    });
  });

  it("rejects other hosts and malformed URLs", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/widgets")).toBeUndefined();
    expect(parseGitHubRemote("https://github.com/acme")).toBeUndefined();
    expect(parseGitHubRemote("https://github.com.evil.example/acme/widgets")).toBeUndefined();
    expect(parseGitHubRemote("https://github.com/acme/widgets/tree/main")).toBeUndefined();
  });
});
