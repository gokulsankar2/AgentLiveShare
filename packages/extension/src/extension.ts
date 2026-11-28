import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  alsHookCommands,
  anthropicSummarizer,
  defaultStateDir,
  GitHubTransport,
  installHooks,
  type ViewFile,
} from "@als/core";
import * as vscode from "vscode";
import { Controller, type Host } from "./controller.js";
import { type Exec, setupMcp } from "./mcp-setup.js";
import {
  activeCount,
  describeAge,
  rowDescription,
  type TeammateRow,
  teammateRows,
} from "./teammates.js";

// VS Code glue for Agent Live Share (docs/ARCHITECTURE.md §3, Week 3). All
// decisions live in Controller; this file wires it to the editor: GitHub
// auth, persisted state, the Teammates tree, the status bar and commands.

const run = (cmd: string, args: string[], cwd: string) =>
  new Promise<{ ok: true; stdout: string } | { ok: false; notFound: boolean; stderr: string }>(
    (resolve) => {
      execFile(cmd, args, { cwd, timeout: 30_000, encoding: "utf8" }, (err, stdout, stderr) => {
        if (!err) return resolve({ ok: true, stdout: stdout.trim() });
        resolve({
          ok: false,
          notFound: (err as NodeJS.ErrnoException).code === "ENOENT",
          stderr: String(stderr),
        });
      });
    },
  );

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel("Agent Live Share");
  context.subscriptions.push(output);

  const host: Host = {
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    git: async (args, cwd) => {
      const r = await run("git", args, cwd);
      return r.ok && r.stdout ? r.stdout : undefined;
    },
    githubAccount: async (interactive) => {
      const session = await vscode.authentication.getSession("github", ["repo"], {
        ...(interactive ? { createIfNone: true } : { silent: true }),
      });
      return session ? { token: session.accessToken, login: session.account.label } : undefined;
    },
    getState: (key, scope) =>
      (scope === "workspace" ? context.workspaceState : context.globalState).get(key),
    setState: async (key, value, scope) => {
      await (scope === "workspace" ? context.workspaceState : context.globalState).update(
        key,
        value,
      );
    },
    makeTransport: (repo, token) =>
      new GitHubTransport({ owner: repo.owner, repo: repo.repo, token }),
    stateDir: (repoId) => defaultStateDir(repoId),
    projectsDir: join(homedir(), ".claude", "projects"),
    readView: async (path) => {
      try {
        const v = JSON.parse(await readFile(path, "utf8")) as ViewFile;
        return v?.v === 1 ? v : undefined;
      } catch {
        return undefined;
      }
    },
    every: (ms, fn) => {
      const t = setInterval(fn, ms);
      return { dispose: () => clearInterval(t) };
    },
    focused: () => vscode.window.state.focused,
    warn: (msg) => void vscode.window.showWarningMessage(msg),
    tier2: () => {
      if (!vscode.workspace.getConfiguration("agentLiveShare").get<boolean>("tier2.enabled"))
        return undefined;
      try {
        return anthropicSummarizer();
      } catch {
        void vscode.window.showWarningMessage(
          "Agent Live Share: Tier-2 summaries are on but no Anthropic credentials were found (ANTHROPIC_API_KEY or 'ant auth login'). Cards stay Tier 1.",
        );
        return undefined;
      }
    },
    clock: Date.now,
    log: (m) => output.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${m}`),
  };
  const controller = new Controller(host);
  context.subscriptions.push({ dispose: () => void controller.stop() });

  // --- Teammates tree ---
  const tree = new TeammatesTree(controller);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("agentLiveShare.teammates", tree),
  );

  // --- Status bar: "👥 2 active" ---
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  context.subscriptions.push(status);
  const render = () => {
    tree.fire();
    const m = controller.mode;
    status.command = undefined;
    switch (m.kind) {
      case "no-repo":
        status.hide();
        return;
      case "off":
        status.text = "👥 Live Share off";
        status.tooltip =
          "Agent Live Share isn't syncing this workspace. Click to preview your card and enable it.";
        status.command = "agentLiveShare.previewCard";
        break;
      case "needs-sign-in":
        status.text = "👥 sign in";
        status.tooltip = "Agent Live Share needs your GitHub account (repo scope) to sync.";
        status.command = "agentLiveShare.resume";
        break;
      case "paused":
        status.text = "👥 paused";
        status.tooltip = "Agent Live Share is paused: nothing is pushed. Click to resume.";
        status.command = "agentLiveShare.resume";
        break;
      case "error":
        status.text = "👥 error";
        status.tooltip = `Agent Live Share: ${m.why}`;
        break;
      default: {
        const n = activeCount(teammateRows(controller.view));
        status.text = `👥 ${n} active`;
        status.tooltip =
          m.kind === "follower"
            ? `Agent Live Share: another window or \`als daemon\` (pid ${m.holderPid ?? "?"}) is syncing this repo.`
            : `Agent Live Share: syncing with ${controller.repo?.owner}/${controller.repo?.repo}.`;
        status.command = "workbench.view.explorer";
      }
    }
    status.show();
  };
  context.subscriptions.push(controller.onChange(render));

  // --- Commands ---
  const repoName = () =>
    controller.repo ? `${controller.repo.owner}/${controller.repo.repo}` : "this repository";
  context.subscriptions.push(
    vscode.commands.registerCommand("agentLiveShare.previewCard", async () => {
      if (!controller.repo) {
        void vscode.window.showWarningMessage(
          `Agent Live Share: ${controller.mode.kind === "no-repo" ? controller.mode.why : "no repository"}.`,
        );
        return;
      }
      const cards = await controller.preview();
      const body = cards.length
        ? cards
            .map(
              (c) =>
                `// ${c.agentId}\n${c.json ? JSON.stringify(JSON.parse(c.json), null, 2) : `// blocked, nothing would be pushed: ${c.reason}`}`,
            )
            .join("\n\n")
        : "// No Claude Code session in this repository in the last 30 minutes, so there's no card yet.";
      const doc = await vscode.workspace.openTextDocument({ content: body, language: "jsonc" });
      await vscode.window.showTextDocument(doc, { preview: true });
      if (controller.enabled) return;
      const choice = await vscode.window.showInformationMessage(
        `Agent Live Share will push cards like these to ${repoName()} (branch agent-sync), where everyone with access to the repository can read them. Cards never contain code, commands or tool output; secrets and personal data are redacted.`,
        { modal: true },
        "Enable Sync for This Workspace",
      );
      if (choice) await controller.enable();
    }),
    vscode.commands.registerCommand("agentLiveShare.disableSync", () => controller.disable()),
    vscode.commands.registerCommand("agentLiveShare.pause", () => controller.pause()),
    vscode.commands.registerCommand("agentLiveShare.resume", async () => {
      if (!controller.enabled) return vscode.commands.executeCommand("agentLiveShare.previewCard");
      await controller.resume();
    }),
    vscode.commands.registerCommand("agentLiveShare.refresh", () => controller.refresh()),
    vscode.commands.registerCommand("agentLiveShare.setupHooks", async () => {
      if (!controller.repo || !controller.repoRoot) {
        void vscode.window.showWarningMessage("Agent Live Share: open a GitHub repository first.");
        return;
      }
      try {
        const cmds = alsHookCommands(context.asAbsolutePath(join("dist", "als.js")), repoName());
        const path = await installHooks(controller.repoRoot, cmds);
        const ignored = await host.git(
          ["check-ignore", ".claude/settings.local.json"],
          controller.repoRoot,
        );
        void vscode.window.showInformationMessage(
          `Agent Live Share: hooks added to ${path}. New Claude Code sessions get a teammate summary at start, a note at each prompt when a teammate's agent finishes or starts, a note between tool calls when one finishes, and a heads-up before editing a file a teammate is on.` +
            (ignored
              ? ""
              : " Note: that file isn't gitignored here; don't commit it (the path only exists on your machine)."),
        );
      } catch (err) {
        void vscode.window.showErrorMessage(
          `Agent Live Share: couldn't set up hooks (${err instanceof Error ? err.message : "error"}).`,
        );
      }
    }),
    vscode.commands.registerCommand("agentLiveShare.setupMcp", async () => {
      if (!controller.repo || !controller.repoRoot) {
        void vscode.window.showWarningMessage("Agent Live Share: open a GitHub repository first.");
        return;
      }
      const server = context.asAbsolutePath(join("dist", "mcp.js"));
      const exec: Exec = run;
      const r = await setupMcp(exec, server, repoName(), controller.repoRoot);
      if (r.ok) {
        void vscode.window.showInformationMessage(
          "Agent Live Share: als-mcp is registered with Claude Code for this project. Start a new Claude Code session to use it.",
        );
        return;
      }
      const copy = "Copy Command";
      const msg =
        r.reason === "claude_not_found"
          ? "The `claude` CLI wasn't found on PATH. Run this in the project folder:"
          : `\`claude mcp add\` failed (${r.detail}). You can run it yourself:`;
      if ((await vscode.window.showWarningMessage(`${msg}\n${r.command}`, copy)) === copy) {
        await vscode.env.clipboard.writeText(r.command);
      }
    }),
  );

  await controller.init();
  render();
}

export function deactivate(): void {}

type Node =
  | { kind: "agent"; row: TeammateRow }
  | { kind: "detail"; label: string; description?: string; icon: string };

class TeammatesTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly controller: Controller) {}

  fire(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "agent") {
      const r = node.row;
      const item = new vscode.TreeItem(r.login, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = rowDescription(r);
      item.tooltip = `${r.agentId} · updated ${describeAge(r.ageSeconds)}${r.stale ? " (stale)" : ""}`;
      item.iconPath = new vscode.ThemeIcon(
        r.stale ? "debug-disconnect" : r.status === "active" ? "sync" : "person",
      );
      return item;
    }
    const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
    if (node.description) item.description = node.description;
    item.iconPath = new vscode.ThemeIcon(node.icon);
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const m = this.controller.mode;
      if (m.kind === "off")
        return [
          {
            kind: "detail",
            label: "Not syncing",
            description: "run “Agent Live Share: Preview Card”",
            icon: "circle-slash",
          },
        ];
      if (m.kind === "paused") return [{ kind: "detail", label: "Paused", icon: "debug-pause" }];
      if (m.kind === "no-repo") return [{ kind: "detail", label: m.why, icon: "info" }];
      const rows = teammateRows(this.controller.view);
      return rows.length
        ? rows.map((row) => ({ kind: "agent" as const, row }))
        : [{ kind: "detail", label: "No teammate agents yet", icon: "info" }];
    }
    if (node.kind !== "agent") return [];
    const r = node.row;
    return [
      { kind: "detail", label: r.branch, description: "branch", icon: "git-branch" },
      ...r.inProgress.map((f) => ({
        kind: "detail" as const,
        label: f,
        description: "editing",
        icon: "edit",
      })),
      ...r.nextTasks.map((t) => ({
        kind: "detail" as const,
        label: t.text,
        description: t.state === "in_progress" ? "in progress" : "next",
        icon: t.state === "in_progress" ? "loading" : "circle-outline",
      })),
    ];
  }
}
