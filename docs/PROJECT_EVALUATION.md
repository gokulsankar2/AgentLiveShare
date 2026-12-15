# Agent Live Share — Technical & Product Evaluation

*Reviewed on 2026-12-14 at commit `5e10d8e`.*

## 1. Problem & Differentiation

### Does it solve a real problem?

Yes. Multiple developers running coding agents on separate clones and feature branches currently work blind to each other until someone opens a pull request or hits a merge conflict. Worse than textual merge conflicts are **semantic conflicts**—modeled directly in [two-person-test-plan.md](eval/two-person-test-plan.md):

- Developer A's agent refactors core types (`status` → `columnId`, `assignee` → `assigneeId`).
- Developer B's agent is mid-flight building a Reports page against the old model.
- Git gives no signal while both are working in parallel, so Developer B finishes and merges stale assumptions—wasting tokens, wall-clock time, and rework.

Similarly, handing off a half-finished feature branch typically forces the next agent to burn tokens re-reading diffs or ingesting raw transcripts.

### How does it compare to existing approaches?

| Category | What it does | How Agent Live Share differs |
| --- | --- | --- |
| **Config-sync tools** (e.g., `agentsync`, shared `CLAUDE.md`) | Sync static rules, skills, and prompts across repos/tools | ALS syncs **live session state** (intent, tasks, active edits, decisions, claims, notes) as work happens |
| **Single-user multi-agent orchestrators** (Claude Code Agent Teams, Cursor background agents, worktree runners) | Coordinate multiple agents controlled by one developer on one machine | ALS coordinates **independent developers** across separate machines using existing GitHub repo permissions |
| **Hosted multiplayer agent harnesses** | Run humans and agents inside a shared cloud session/workspace | ALS has **no backend server**, requires no new accounts/ACLs, and never sends raw transcripts to a third-party service |

### What is genuinely innovative here?

1. **Repo-as-auth-boundary sync over an orphan branch (`agent-sync`):** Using GitHub's REST API with `If-None-Match` ETag polling (304 responses don't count against the primary rate limit) and single-writer compare-and-swap writes keeps `main` history and PRs completely clean while requiring zero backend infrastructure ([ARCHITECTURE.md](ARCHITECTURE.md)).
2. **Distilled ~1 KB semantic cards + mid-task hook injection:** Instead of sharing raw transcripts (high token cost and secret-leakage risk), transcripts are distilled into bounded ~1 KB cards and surfaced *inside* a running agent via Claude Code hooks (`SessionStart`, `PreToolUse`, `UserPromptSubmit`, and throttled `PostToolUse` updates in [hooks.ts](../packages/core/src/hooks/hooks.ts)).
3. **File-based IPC decoupling:** Only one daemon per repo per machine (hosted in VS Code or `als daemon`) talks to GitHub. Ephemeral stdio MCP servers ([server.ts](../packages/mcp-server/src/server.ts)) and CLI hooks read local `view.json` and append writes to `outbox/`, avoiding duplicate GitHub polling and local port management.

---

## 2. Current Gaps & Open Challenges

For daily developer adoption and a conclusive value proposition, several gaps documented in the repository remain important to close:

1. **`Bash`-edit blind spot:** As recorded in [docs/eval/auto/README.md](eval/auto/README.md), agents frequently edit files through `Bash` (`sed -i`, `python3`, heredocs) rather than `Edit`/`Write`/`MultiEdit`/`NotebookEdit`. Because `files.modified` and the `PreToolUse` `als check` hook only track explicit edit tools, cards in both human and simulated runs often show `0` modified files and conflict warnings do not fire. Supplementing transcript tracking with `git status` / `git diff` in the daemon would capture `Bash`-originated file edits cleanly.
2. **Empirical A/B ROI still needs larger `n`:** In [TASKLOG.md](eval/auto/TASKLOG.md), Series 2 (under the `together` start rule) currently has two valid runs per arm (`auto-20261214-012613` ALS: 11/11 at consumer merge vs. `013334` control: 4/7; followed by `015626` ALS timing miss at 4/7 and `020308` control: 11/11), and multi-user dogfooding in [README.md](../README.md) is still pending. Larger sample sizes across Scenarios 1–3 are needed to prove net token/rework savings over the ~40 s propagation delay and hook-injection overhead.
3. **GitHub branch visibility & single-tool coupling:** An orphan `agent-sync` branch still appears in a repository's branch list and generates ~360 ETag polls/hr per active user. Additionally, while `TranscriptAdapter` is cleanly abstracted, only Claude Code is implemented today.

---

## 3. Technical Depth Assessment

Across ~24,251 lines of strict TypeScript (`packages/` + `docs/eval/auto/`) and 47 Vitest files (625 tests passing and 5 `todo` in a sandboxed test run, with 1 `ps`-dependent test in [agent-process.test.ts](../packages/core/src/hooks/agent-process.test.ts) sensitive to OS process-table sandboxing), the codebase stands well above typical AI-wrapper projects because of its **distributed systems, security engineering, and empirical rigor**:

### Distributed Systems & Fault Tolerance

- **Conflict-free state convergence:** Cards are partitioned one file per agent (`.agents/sessions/<agentId>.json`), merged as a grow-only map of LWW registers ordered by monotonic `seq` rather than wall-clock timestamps, with `updatedAt`-aware tombstones so GC'd-then-resumed sessions are not permanently hidden ([merge.ts](../packages/core/src/sync/merge.ts)).
- **Throttled, resilient publishing:** [publisher.ts](../packages/core/src/sync/publisher.ts) handles significance-tiered debouncing (`HIGH`/`MED`/`LOW`), `semanticHash` deduplication, CAS retries with jittered backoff, and remote `seq` recovery.
- **Fault-injection simulation:** [simulation.test.ts](../packages/core/src/sync/simulation.test.ts) runs multiple daemons concurrently against `MemoryRemote` / `MemoryTransport` with seeded random latency, stale/reordered reads, spurious conflicts, outages, and lost responses to verify monotonic views and eventual convergence.

### Defense-in-Depth Security & Privacy

- **Redaction before budgeting + fail-closed egress gate:** Free-text fields are scrubbed at full length before truncation/budgeting (so secrets cannot be sliced past regexes), invisible format characters (`\p{Cf}`) are stripped first, and the final serialized JSON is decoded and re-scanned field-by-field before any push ([redact.ts](../packages/core/src/redact/redact.ts)).
- **ReDoS-resistant untrusted team config:** `neverSyncPaths` globs from `.agents/config.json` are matched via an $O(n \times m)$ dynamic program rather than compiled to JS regexes (including UTF-16 unit-safe case folding for characters like `"İ"`), `extraPatterns` are constrained to a polynomial subset, and allowlist entries are validated so collaborators cannot neutralize secret rules ([glob.ts](../packages/core/src/redact/glob.ts), [redact.ts](../packages/core/src/redact/redact.ts)).
- **Prompt-injection & echo defenses:** Teammate data returned by MCP tools and hooks is wrapped in `teammateData()` with a dynamically sized backtick fence, escaping of Unicode line breaks and bidi controls, and an explicit untrusted-data preface ([tools.ts](../packages/core/src/teamview/tools.ts)), paired with echo filtering so teammate context does not leak back into your own card.

### Scientific Evaluation Harness

- Instead of assuming the tool helps, [docs/eval/auto](eval/auto/README.md) implements a blind, controlled A/B runner (`als` vs. `control`) with fail-closed cost/turn/rate-limit circuit breakers, automated staging acceptance grading (`grade-run.mjs`), and [compare.ts](eval/auto/src/compare.ts) to measure whether ALS reduces rework and follow-up cost against a real baseline.

---

## 4. High-Leverage Next Steps

1. **Add a 20-second demo GIF at the top of [README.md](../README.md)** showing Scenario 1 end-to-end (teammate merges a schema refactor → running agent gets interrupted mid-task via `PostToolUse` and adapts before merging broken code).
2. **Close the `Bash`-edit file tracking gap** by supplementing transcript edit-tool extraction with local `git status` / `git diff` file tracking in the daemon.
3. **Publish completed A/B comparison results** from [compare.ts](eval/auto/src/compare.ts) and multi-user dogfooding metrics once Series 2 and Scenario 2/3 runs complete.
