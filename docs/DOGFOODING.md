# Dogfooding Agent Live Share

This guide is for teammates trying Agent Live Share on a real repository for a few days. The goal, from [ARCHITECTURE.md §3](ARCHITECTURE.md) (Week 4), is **2+ people, 3+ days, one real repo**. You'll use it in your normal Claude Code work and report what helps, what's wrong, and what feels off. Along the way we collect the numbers for the README's metrics table and record the demo GIF.

Setup takes about 15 minutes.

## Before you start: what gets shared

Everyone with read access to the chosen repo can read your cards. Agree on the repo as a team, and **prefer a private repo**.

- **What's shared:** for each Claude Code session in that repo, one small card (≤ 1.5 KB) on an orphan branch `agent-sync`: the session's intent (first sentence of your request), a short summary, your task list, repo-relative file names you edited, your branch and HEAD, advisory claims and notes you posted.
- **What's not shared:** code, diffs, commands, tool output, or anything outside the repo. Secrets, emails, phone numbers, home paths and public IPs are redacted, and a final gate blocks any card that still contains one.
- **You see it first.** **Preview Card** shows the exact card before you enable anything. Nothing is pushed until you click **Enable**.
- **You can stop any time.** **Pause Sync** stops all pushes, and teammates see your card go stale. **Disable Sync for This Workspace** turns it off for the repo.
- **Optional Tier 2** sends redacted excerpts of your sessions to the Anthropic API under *your own* key. It's off unless you turn it on (see below).

## What you need

- Node ^22.12, ^24 or ≥ 26 (vitest 5 needs one of these to run the tests) and pnpm 12
- VS Code 1.95 or newer
- Claude Code (CLI or desktop app) with its `claude` command on PATH (for "Set up MCP")
- Push access to the dogfood repo
- `gh` (GitHub CLI), signed in. Optional, but handy for the checks below.

## Setup (each participant)

### 1. Build and install the extension

```bash
git clone https://github.com/gokulsankar2/AgentLiveShare.git
```

```bash
cd AgentLiveShare && pnpm install && pnpm typecheck && pnpm --filter agent-live-share package
```

```bash
code --install-extension packages/extension/agent-live-share.vsix
```

If someone shares a ready-built `agent-live-share.vsix` with you, only the last command is needed.

### 2. Turn it on in the dogfood repo

Open the dogfood repo in VS Code. Its `origin` must be on GitHub. Then, from the Command Palette:

1. **Agent Live Share: Preview Card.** If you've used Claude Code in this repo in the last 30 minutes you'll see your card(s); otherwise it says there's nothing yet. Read it. If anything there shouldn't be shared, stop and tell us.
2. Click **Enable Sync for This Workspace** and sign in to GitHub when asked. The status bar shows `👥 N active`.
3. **Agent Live Share: Set up MCP for Claude Code.** This registers the `als` MCP server for this repo, for you only. If `claude` isn't found, copy the command it shows and run it in the repo folder.
4. **Agent Live Share: Set up Hooks for Claude Code.** This adds four hooks to `.claude/settings.local.json`:
   - `SessionStart` gives each new session a teammate summary;
   - `PreToolUse` gives your agent a heads-up before it edits a file a teammate is on;
   - `UserPromptSubmit` tells it, with your next prompt, which teammates' agents finished or started;
   - `PostToolUse` tells it between tool calls, during a long task, that a teammate's agent finished or pushed, and once per teammate session that one started.

   If you set up hooks before `PostToolUse` was added, run this command again.

   If the message says the file isn't gitignored, add `.claude/settings.local.json` to the repo's `.gitignore`. It holds a path that only exists on your machine.
5. Start a **new** Claude Code session in the repo. Hooks and MCP servers load at session start.

Check it works: ask Claude *"what are my teammates working on?"*. It should call `get_team_status`.

### 3. Optional: Tier-2 summaries

Turn on **Settings → Agent Live Share › Tier 2: Enabled**, make sure VS Code can see `ANTHROPIC_API_KEY` (or run `ant auth login` once), then reload the window. Claude Haiku rewrites your card's intent and summary at most every 3 minutes per session. That costs about $0.0001 per call, typically under a cent a day.

### 4. Optional: team redaction rules (one person)

To add redaction patterns, allowlist entries, or paths that must never appear on a card, put a `.agents/config.json` on the `agent-sync` branch. It's created on the first push. Example:

```json
{ "v": 1, "neverSyncPaths": ["internal/**", "*.secrets.yaml"], "extraPatterns": ["ACME-[0-9]{6}"] }
```

```bash
gh api -X PUT "repos/<owner>/<repo>/contents/.agents/config.json" -f branch=agent-sync -f message="als: team config" -f content="$(base64 < config.json)"
```

On Linux use `base64 -w0` so the output isn't line-wrapped. This command creates the file; to change it later, add `-f sha=<current blob sha>`, or edit it on a checkout of the `agent-sync` branch.

An invalid config (bad JSON, or an unsafe pattern) blocks **everyone's** pushes until it's fixed. The Output channel says why.

## Day to day

Just work as usual. Some things to try:

- *"What is \<teammate\> working on?"* and *"Is anyone touching src/payments?"* use `get_team_status` and `check_conflicts`.
- *"Claim src/billing/\*\* for an hour"* and *"release my claims"* use `claim_paths` and `release_paths`.
- *"Tell the team I'm refactoring session.ts"* uses `post_note` (≤ 200 characters, redacted, readable by everyone with repo access).
- *"Pick up where \<teammate\> left off"*, or the `resume_from_teammate` prompt, gives you a handoff brief with their branch and next tasks.
- Edit a file a teammate's agent is on. Your agent should mention the heads-up. It's advisory: the edit is never blocked.
- Give your agent a long task and have a teammate's agent finish a related change while it works. Within about a minute (sync, plus at most one check every 20 s) and its next tool call, it should compare that change with its plan, and ask you if the way forward isn't clear. While your agent is only waiting on a subagent or one long command, the note arrives when that returns.

The **Teammates** view in the Explorer shows the same information to you.

## What to record

Keep a short log per day, a few lines is plenty. Every item is useful, especially the ones that felt wrong.

```text
Date / your GitHub login:
- Useful moments (agent knew something it wouldn't have otherwise):
- Wrong or stale info (a teammate shown as working when they weren't, wrong intent, missing files):
- Heads-ups: right ones / wrong ones / missed ones:
- Redaction: anything [REDACTED:…] that wasn't secret (note the rule name), or anything that should have been redacted and wasn't (DON'T paste the secret; describe it):
- Text from Agent Live Share that confused you or your agent, or nudged it to do something you didn't want:
- Errors in View → Output → "Agent Live Share":
```

At the end of each day, also save the **Output → Agent Live Share** log to a file. Its timestamps for "pushed …" and "teammate update: …" are how we measure propagation across machines.

For the metrics table, one person runs this at the end of the dogfood to record card sizes:

```bash
for p in $(gh api "repos/<owner>/<repo>/git/trees/agent-sync?recursive=1" --jq '.tree[] | select(.path|test("^\\.agents/sessions/.*\\.json$")) | .path'); do gh api "repos/<owner>/<repo>/contents/$p?ref=agent-sync" --jq .content | base64 -d | wc -c; done
```

Calls per hour come from the same Output log: the window doing the syncing writes a `calls in the last hour: …` line every 10 minutes and once more when it stops, plus a `tier-2 since start: …` cost line if Tier 2 is on.

## Recording the demo GIF

The README wants a short GIF of two agents avoiding a conflict. When you have two people (or two machines) set up:

1. A asks their agent to claim a directory (*"claim src/billing/\*\* for 30 minutes, I'm reworking invoices"*) and start editing a file there.
2. B asks their agent to change a file in the same directory.
3. B's agent should get the heads-up, mention A's claim, and check before going ahead.

Record B's screen. On macOS, ⇧⌘5 records a region; convert the video to a GIF with any converter. Keep it under ~20 seconds, and make sure nothing private is on screen.

## Troubleshooting

| You see | What to do |
|---|---|
| `👥 Live Share off` | Sync isn't enabled for this workspace: run **Preview Card** and click **Enable**. |
| `👥 sign in` | Click it and sign in to GitHub (repo scope). |
| `👥 paused` | Pause is global, across all your workspaces. Click it, or run **Resume Sync**. |
| `👥 error` | Hover for the reason, then check **Output → Agent Live Share**. |
| Tooltip says another window or `als daemon` is syncing | Expected: only one window per repo syncs, and the others follow it. |
| The agent has no `als` tools | Run **Set up MCP**, then start a *new* Claude Code session. |
| No teammate summary at session start, no heads-up | Run **Set up Hooks**, then start a *new* session. Check `.claude/settings.local.json` has four entries ending in `--als-hook` (`SessionStart`, `PreToolUse`, `UserPromptSubmit`, `PostToolUse`). |
| "the als daemon hasn't fetched…" in tool output | The extension isn't running for this repo: open it in VS Code and check the status bar. |
| Nothing pushed, Output says the team config is invalid | Fix `.agents/config.json` on `agent-sync` (see step 4). |

## When we're done

- **Disable Sync for This Workspace** in the dogfood repo.
- Remove the hooks: delete the four `--als-hook` entries from `.claude/settings.local.json`, or run `node <AgentLiveShare>/packages/cli/dist/index.js hooks uninstall` in the repo.
- Remove the MCP server: `claude mcp remove als --scope local` in the repo folder.
- Ended cards are cleaned up automatically after 7 days (any card after 30 days without an update). To remove everything at once, the repo owner deletes the `agent-sync` branch.
- Send your daily logs and saved Output logs to the project owner.
