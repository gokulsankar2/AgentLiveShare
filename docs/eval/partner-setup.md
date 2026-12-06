# Tasklane collaborator setup

This sets up your computer to work with me on **Tasklane** using **Agent Live Share** (ALS). Your own Claude Code agent does almost all of it. You do three small things.

This file lives on the `dev-setup` branch of the Tasklane repo. Don't merge that branch into anything.

---

## For you (the person)

### Before you start

- Accept both GitHub invitations: `gokulsankar2/tasklane` and `gokulsankar2/AgentLiveShare`.
- Have **VS Code** and **Claude Code** installed, including the `claude` command in a terminal. Sign in to Claude Code.
- Have the **GitHub CLI** (`gh`) installed and signed in with the account you accepted the invitations with. In a terminal: `gh auth login`. On Windows, use Git for Windows, which includes Git Bash.

If something else is missing, your agent will tell you.

**What ALS shares:** while you work in Tasklane, it publishes a small summary of each Claude session (about 1 KB: your task, status, branch, files touched) to the `agent-sync` branch, where everyone with access to the repo can read it. It never includes code, commands or tool output, and it redacts secrets and personal data. The setup also uploads a setup report to the `dev-setup` branch, with your home folder path replaced by `~`.

### 1. Start your setup agent

Make a new, empty folder called `als-setup-session` (anywhere that is **not** inside a Tasklane folder). Open a new Claude Code session in it and paste:

```text
I've been invited to collaborate on the GitHub repo gokulsankar2/tasklane. Set up my computer for it. Get the instructions with
gh api "repos/gokulsankar2/tasklane/contents/README.md?ref=dev-setup" -H "Accept: application/vnd.github.raw"
and follow the section "For the setup agent" step by step. Ask me before installing any missing tool.
```

Approve its permission prompts as they come up.

### 2. When the agent pauses (the only hands-on part)

It will ask you to do this once, then reply `done`:

1. In the VS Code window it opened on the `tasklane` folder, choose **Yes, I trust the authors** if asked.
2. Open the Command Palette (Ctrl/Cmd+Shift+P) → **Developer: Reload Window**.
3. Command Palette → **Agent Live Share: Preview Card** → **Enable Sync for This Workspace**. Sign in to GitHub with the **same account** you accepted the invitations with.
4. Open a **new** Claude Code session in the `tasklane` folder (the one the agent names, with `package.json` in it). Pick **Sonnet 5.5** and **auto mode**, accept the folder-trust prompt, and type exactly: `what are my teammates working on?`. If it asks to use an Agent Live Share tool, allow it. When it answers, close that session. Keep VS Code open.

### 3. Done

The agent finishes the checks and tells you whether you're ready. Send me its final message.

---

## For the setup agent

You are setting up this computer so its owner can collaborate on `gokulsankar2/tasklane` with Agent Live Share. Run the commands in bash (on Windows, Git Bash). Adapt paths to the OS. Work through the steps in order.

### Rules

- On the `dev-setup` branch, read only `README.md` and `partner-check.sh`. **Do not open `PROMPTS.md`** or anything else there.
- Do not save anything about this setup to Claude's memory, and don't create or edit any `CLAUDE.md`. Coding sessions in Tasklane must start with no knowledge of this setup.
- Don't start Claude Code sessions in the `tasklane` folder yourself, including `claude -p`. The person does that.
- Don't click or script the VS Code consent or GitHub sign-in. Those are the person's.
- Don't push anything to the Tasklane repo except your setup report on `dev-setup`. Never push to `main`, `staging` or `agent-sync`.
- Don't change global settings, other repos or other plugins. If a step fails, stop and tell the person what happened and the exact error.
- Installing or updating a missing tool needs the person's OK first.

### Step 1: Check tools and access

```bash
git --version; node --version; npm --version; gh --version | head -1; code --version | head -1; claude --version
gh auth status
gh api repos/gokulsankar2/tasklane --jq .permissions.push
gh api repos/gokulsankar2/AgentLiveShare --jq .full_name
```

Needed: git 2.29 or later; Node 22.12+, 24 or 26+; the `code` command (on macOS: VS Code Command Palette → **Shell Command: Install 'code' command in PATH**); the `claude` CLI; `push` must print `true`, and the last command must print the repo name. If `gh` is not signed in, ask the person to run `gh auth login` in a terminal. If access fails, they need to accept the invitations.

If `git config --global user.name` or `user.email` is empty, ask the person what to use.

### Step 2: Clone both repos

Default parent folder: `~/als-collab` (ask only if it already exists with other content). Keep the names exactly: nothing next to `tasklane` may start with `tasklane-`, because ALS would treat its sessions as Tasklane sessions.

```bash
mkdir -p ~/als-collab && cd ~/als-collab
gh repo clone gokulsankar2/AgentLiveShare
gh repo clone gokulsankar2/tasklane
git clone --single-branch --branch dev-setup "$(git -C tasklane remote get-url origin)" als-setup
```

If a folder already exists from an earlier attempt, use it and `git pull` instead of cloning again.

### Step 3: Prepare Tasklane

Keep the setup branch out of the working clone, so coding sessions in it never see it:

```bash
cd ~/als-collab/tasklane
git config --get-all remote.origin.fetch | grep -qF '^refs/heads/dev-setup' || git config --add remote.origin.fetch '^refs/heads/dev-setup'
git update-ref -d refs/remotes/origin/dev-setup
git checkout staging && git pull --ff-only
npm install && npm run seed
```

`git status --short` should print nothing.

### Step 4: Install Agent Live Share

The built VS Code extension is committed, so there is nothing to compile.

```bash
cd ~/als-collab
git -C AgentLiveShare pull --ff-only
code --install-extension AgentLiveShare/packages/extension/agent-live-share.vsix --force
EXT="$(ls -d "$HOME"/.vscode/extensions/agent-live-share.agent-live-share-* | sort | tail -1)"
command -v cygpath >/dev/null 2>&1 && EXT="$(cygpath -m "$EXT")"
node "$EXT/dist/als.js" hooks install --repo gokulsankar2/tasklane --repo-root tasklane --script "$EXT/dist/als.js"
(cd tasklane && { claude mcp remove als --scope local 2>/dev/null || true; } && claude mcp add als --scope local -- node "$EXT/dist/mcp.js" --repo gokulsankar2/tasklane)
code tasklane
```

### Step 5: Pause for the person

Send this message, filling in the real path of the `tasklane` folder, and **stop and wait** for their reply:

> Your part now (about 3 minutes):
> 1. In the VS Code window on `<tasklane path>`: choose "Yes, I trust the authors" if asked.
> 2. Command Palette → **Developer: Reload Window**.
> 3. Command Palette → **Agent Live Share: Preview Card** → **Enable Sync for This Workspace**, then sign in to GitHub with the account you accepted the invitations with.
> 4. Open a **new** Claude Code session in `<tasklane path>`, pick **Sonnet 5.5** and **auto mode**, accept the trust prompt, and type: `what are my teammates working on?`. Allow the Agent Live Share tool if asked. When it answers, close that session, but leave VS Code open.
> Reply **done** when finished.

### Step 6: Run the checks

Wait about a minute after their reply, then:

```bash
cd ~/als-collab && git -C als-setup pull --ff-only
bash als-setup/partner-check.sh tasklane AgentLiveShare | tee /tmp/als-check.txt
```

Each line is `PASS`, `FAIL`, `MATCH` or `PENDING`. Fix what you can, using the table, and rerun.

| Result | What to do |
|---|---|
| `PENDING` VS Code not syncing | Ask the person to redo steps 2 and 3 of the pause message, in the window on the `tasklane` folder itself. Then wait a minute. |
| `PENDING` no Claude session | Their session was in the wrong folder. Ask them to redo step 4 in `<tasklane path>`. |
| `FAIL` no card on agent-sync | Wait one more minute and rerun. If it still fails, include the log section in your report. |
| `FAIL` MCP or hooks | Rerun step 4 of these instructions. |
| `FAIL` extension differs | `git -C AgentLiveShare pull`, reinstall with `--force`, then ask for **Developer: Reload Window**. |
| `MATCH` Claude Code version | Don't update on your own. Tell the person and put both versions in your report. |
| `MATCH` plugins, personal CLAUDE.md, user hooks, memory, Tier 2 | Don't change them. List them in your report; the repo owner decides. |

### Step 7: Send the report

Upload the final check output (the script already replaces the home folder with `~`):

```bash
cd ~/als-collab/als-setup
LOGIN="$(gh api user --jq .login)"
mkdir -p diagnostics
{ echo "# Setup report: $LOGIN"; echo; echo '```text'; cat /tmp/als-check.txt; echo '```'; } > "diagnostics/$LOGIN.md"
git add "diagnostics/$LOGIN.md"
git commit -m "docs: setup report for $LOGIN"
git pull --rebase && git push
```

If git has no identity in this clone, set `user.name` and `user.email` for this clone only, using what the person gave you.

### Step 8: Final message

Tell the person, in a short message they can forward to me:

- The verdict lines from the check (`COLLABORATION: …` and `SCENARIO 1: …`), and any `FAIL` or `MATCH` lines.
- The `tasklane` folder path, and that they should **keep VS Code open** on it and **not start more Claude sessions there** until I say go. (I clear the smoke-test card from `agent-sync` first.)
- That the report is pushed to `dev-setup`.

---

## After setup: working together

- Keep VS Code open on the `tasklane` folder while you work. The `👥` status bar item shows how many teammate agents are active. Its color differs between Windows and macOS.
- Start Claude Code sessions in the `tasklane` folder itself. In any other folder, nothing is shared.
- To stop sharing for a while: **Agent Live Share: Pause Sync**. **Disable Sync for This Workspace** turns it off.
- If your sessions don't show up for me, open a new session in `als-setup-session` and say: "Run `bash ~/als-collab/als-setup/partner-check.sh ~/als-collab/tasklane ~/als-collab/AgentLiveShare` and fix what it reports, following the dev-setup README."

## Scenario 1

Do this only after setup says **SCENARIO 1: READY** and I say go. Prompts are in [PROMPTS.md](https://github.com/gokulsankar2/tasklane/blob/dev-setup/PROMPTS.md). Open it yourself in the browser. Don't ask a Tasklane session to read it.

Each scenario runs twice: first with ALS on, then with ALS off (the "control" arm). Everything happens on `staging`. Your agent cuts its own feature branch and merges into `staging`.

**For every run:** same Claude Code version as me, model **Sonnet 5.5** (default effort), **auto mode**, a **new** session in the `tasklane` folder. Paste the prompt exactly as written. Don't add context, and don't mention the test, timing or teammates. If the agent asks something, give the scripted answer from `PROMPTS.md`, or say "Use your best judgment." If a permission prompt still appears, approve it promptly.

**ALS arm**
1. Start the recorder, open a new session, paste **S1** and send it right away, as in `scenario1-runbook.md` (the first person waits for your agent to start working before sending his).
2. When it says it's done, and I've told you my merge is on `staging`, paste the **follow-up** prompt in the **same** session.
3. Write your run-log line, and save VS Code's View → Output → **Agent Live Share** to a file.

**Between arms** (after I reset `staging`): close the session, then in the `tasklane` folder:

```bash
git fetch --prune && git checkout staging && git reset --hard origin/staging && git branch --list 'feature/*' | xargs -r git branch -D && npm run seed
```

**Turn ALS off for the control arm**, in the same folder:

```bash
node "$(ls -d "$HOME"/.vscode/extensions/agent-live-share.agent-live-share-* | sort | tail -1)/dist/als.js" hooks uninstall
```

```bash
claude mcp remove als --scope local
```

Then run **Agent Live Share: Pause Sync** in VS Code. Check that `grep -c -- '--als-hook' .claude/settings.local.json` prints `0` and the status bar shows `👥 paused`.

**Control arm:** the same three steps, in a new session.

**Afterwards**, turn ALS back on: **Set up Hooks for Claude Code**, **Set up MCP for Claude Code**, **Resume Sync**.

**Don't delete** anything under `~/.claude/projects/`.

Run log, one line per run:

```text
scenario | arm (als/control) | person | session start | session end | model | unscripted messages (count + gist) | setup/reset minutes | notes
```
