# Agent Live Share

See what your teammates' coding agents (Claude Code) are working on in this repository, synced through the repo's `agent-sync` branch.

## Getting started

1. Open a GitHub repository.
2. Run **Agent Live Share: Preview Card**. It shows exactly what would be shared: one small card per recent Claude Code session (intent, tasks, file names), with secrets and personal data redacted. It never contains code, commands or tool output.
3. Click **Enable Sync for This Workspace** and sign in to GitHub. The choice is stored on your machine for this workspace only.
4. Run **Agent Live Share: Set up MCP for Claude Code**, then start a new Claude Code session. Ask it "what are my teammates working on?".

The **Teammates** view in the Explorer and the `👥 N active` status bar item show who's working on what. **Pause Sync** stops all pushes (teammates see your card go stale). **Disable Sync for This Workspace** turns it off here.

Everyone with access to the repository can read the cards. Teammates' cards are shown to your agent as untrusted data.
