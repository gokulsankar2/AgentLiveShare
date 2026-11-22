import type { AgentStatus, Task, ViewFile } from "@als/core";

// What the Teammates tree and the status bar show — pure, so it's tested
// without VS Code. Card text here is shown to the human in the editor UI;
// it is never fed to an agent (als-mcp does that, with framing).

export interface TeammateRow {
  agentId: string;
  login: string;
  status: AgentStatus;
  intent: string;
  branch: string;
  ageSeconds: number;
  stale: boolean;
  inProgress: string[];
  nextTasks: Task[];
}

const ORDER: Record<AgentStatus, number> = { active: 0, waiting_on_user: 1, idle: 2, ended: 3 };

/** Teammates (not this machine's own agents), live ones first; ended agents left out. */
export function teammateRows(view: ViewFile | undefined): TeammateRow[] {
  if (!view) return [];
  const own = new Set(view.ownAgentIds);
  return Object.values(view.agents)
    .filter(({ card }) => !own.has(card.agentId) && card.status !== "ended")
    .map(({ card, ageSeconds, stale }) => ({
      agentId: card.agentId,
      login: card.owner.login,
      status: card.status,
      intent: card.intent,
      branch: card.git.branch,
      ageSeconds,
      stale,
      inProgress: card.files.inProgress.filter((f) => !/^\+\d+ more$/.test(f)),
      nextTasks: card.tasks.filter((t) => t.state !== "done"),
    }))
    .sort(
      (a, b) =>
        Number(a.stale) - Number(b.stale) ||
        ORDER[a.status] - ORDER[b.status] ||
        (a.login < b.login ? -1 : a.login > b.login ? 1 : 0),
    );
}

/** Teammates whose agent is working or waiting on its user right now (not idle, not stale). */
export function activeCount(rows: readonly TeammateRow[]): number {
  return rows.filter((r) => !r.stale && (r.status === "active" || r.status === "waiting_on_user"))
    .length;
}

export function describeAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

const STATUS_LABEL: Record<AgentStatus, string> = {
  active: "working",
  waiting_on_user: "waiting for its user",
  idle: "idle",
  ended: "ended",
};

/** One-line description for a teammate's tree item. */
export function rowDescription(r: TeammateRow): string {
  const status = r.stale ? `no update ${describeAge(r.ageSeconds)}` : STATUS_LABEL[r.status];
  return r.intent ? `${status} · ${r.intent}` : status;
}
