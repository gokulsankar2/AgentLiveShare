import {
  type AgentCard,
  MAX_CARD_BYTES,
  serializedCardBytes,
  TARGET_CARD_BYTES,
} from "../schema.js";
import { MORE_MARKER } from "./card.js";
import { firstSentence, truncate } from "./text.js";

// Budgeter — docs/ARCHITECTURE.md §1.4. Shrinks a card until its serialized
// size is ≤ target. Spec drop order first; the steps after "summary" go past
// the spec so the hard cap holds for any schema-valid input. Throws (fail
// closed) if even the minimal card is over the hard cap.

export class BudgetError extends Error {
  override name = "BudgetError";
}

export interface BudgetOptions {
  target?: number;
  max?: number;
}

export interface BudgetResult {
  card: AgentCard;
  bytes: number;
  /** Names of the steps that removed something, in order. */
  steps: string[];
}

type Step = { name: string; apply: (c: AgentCard) => AgentCard | undefined };

/** Halve a string's length, ending at "" — so a step loop always terminates. */
function shorten(text: string): string | undefined {
  if (!text) return undefined;
  return text.length <= 8 ? "" : truncate(text, Math.floor(text.length / 2));
}

/** File names the spec-order steps keep, over both lists, before moving on to tasks. */
export const MIN_MODIFIED_FILES = 3;

/** Drop the oldest real entry into the `+N more` marker, keeping at least `keep`. */
function shrinkModified(c: AgentCard, keep: number): AgentCard | undefined {
  const m = c.files.modified;
  const last = m[m.length - 1] ?? "";
  const marker = MORE_MARKER.exec(last);
  const real = marker ? m.slice(0, -1) : m;
  if (real.length <= keep) return undefined;
  const hidden = (marker ? Number(marker[1]) : 0) + 1;
  return { ...c, files: { ...c.files, modified: [...real.slice(0, -1), `+${hidden} more`] } };
}

/** Drop the oldest file in progress into the `+N more` marker, keeping at least `keep`. */
function shrinkInProgress(c: AgentCard, keep: number): AgentCard | undefined {
  const { modified, inProgress } = c.files;
  if (inProgress.length <= keep) return undefined;
  const marker = MORE_MARKER.exec(modified[modified.length - 1] ?? "");
  const real = marker ? modified.slice(0, -1) : modified;
  const hidden = (marker ? Number(marker[1]) : 0) + 1;
  return {
    ...c,
    files: { modified: [...real, `+${hidden} more`], inProgress: inProgress.slice(0, -1) },
  };
}

const STEPS: readonly Step[] = [
  {
    // The sentences after the intent's first are a bonus: they never push
    // anything else off a card.
    name: "intent.extra",
    apply: (c) => {
      const intent = firstSentence(c.intent);
      return intent && intent !== c.intent ? { ...c, intent } : undefined;
    },
  },
  // --- spec order (§1.4; revised in Week 3 and in the Nov 2026 review) ---
  {
    name: "files.modified",
    // Keeps the most recent few files: a bare "+N more" tells a teammate
    // nothing. Files in progress are the most recent ones.
    apply: (c) => shrinkModified(c, Math.max(0, MIN_MODIFIED_FILES - c.files.inProgress.length)),
  },
  {
    // Like the files tail, it goes before anything a teammate taking over the
    // work needs (review, Nov 2026).
    name: "files.inProgress.tail",
    apply: (c) => shrinkInProgress(c, MIN_MODIFIED_FILES),
  },
  {
    name: "tasks.done",
    apply: (c) => {
      const i = c.tasks.findIndex((t) => t.state === "done");
      return i === -1 ? undefined : { ...c, tasks: c.tasks.filter((_, j) => j !== i) };
    },
  },
  {
    // Decisions are the "why" a teammate picking up the work can't get from
    // the diff; they used to be dropped first, so Tier 2's never survived.
    name: "decisions",
    apply: (c) => (c.decisions.length ? { ...c, decisions: c.decisions.slice(0, -1) } : undefined),
  },
  {
    name: "summary",
    apply: (c) => {
      const s = shorten(c.summary);
      return s === undefined ? undefined : { ...c, summary: s };
    },
  },
  {
    // A note is something the user explicitly posted for teammates (post_note),
    // so it outlasts finished tasks and the summary. Oldest goes first.
    name: "notes",
    apply: (c) => (c.notes.length ? { ...c, notes: c.notes.slice(1) } : undefined),
  },
  // --- beyond spec: guarantee the hard cap ---
  {
    name: "files.inProgress",
    apply: (c) => shrinkInProgress(c, 0),
  },
  {
    name: "tasks",
    apply: (c) => (c.tasks.length ? { ...c, tasks: c.tasks.slice(0, -1) } : undefined),
  },
  {
    // A push teammates may not have heard of outlasts plan items, the oldest
    // first. It used to go right after the files tail; in a real run a full
    // card then lost the push to staging and kept the feature branch's.
    name: "git.landedBefore",
    apply: (c) => {
      if (!c.git.landedBefore) return undefined;
      const { landedBefore, ...git } = c.git;
      const rest = landedBefore.slice(0, -1);
      return { ...c, git: rest.length ? { ...git, landedBefore: rest } : git };
    },
  },
  {
    name: "claims",
    apply: (c) => (c.claims.length ? { ...c, claims: c.claims.slice(0, -1) } : undefined),
  },
  {
    name: "blockers",
    apply: (c) => (c.blockers.length ? { ...c, blockers: c.blockers.slice(0, -1) } : undefined),
  },
  { name: "files.modified.rest", apply: (c) => shrinkModified(c, 0) },
  {
    name: "files.modified.marker",
    apply: (c) =>
      c.files.modified.length ? { ...c, files: { ...c.files, modified: [] } } : undefined,
  },
  {
    name: "intent",
    apply: (c) => {
      const s = shorten(c.intent);
      return s === undefined ? undefined : { ...c, intent: s };
    },
  },
  {
    // Small and high value, so nearly last. Dropped whole: a cut branch name
    // names no ref.
    name: "git.landed",
    apply: (c) => {
      if (!c.git.landed) return undefined;
      const { landed: _, ...git } = c.git;
      return { ...c, git };
    },
  },
  {
    name: "git.branch",
    apply: (c) => {
      if (c.git.branch.length <= 20) return undefined;
      return { ...c, git: { ...c.git, branch: truncate(c.git.branch, 20) } };
    },
  },
];

export function budgetCard(card: AgentCard, opts: BudgetOptions = {}): BudgetResult {
  const target = opts.target ?? TARGET_CARD_BYTES;
  const max = opts.max ?? MAX_CARD_BYTES;
  let current = card;
  let bytes = serializedCardBytes(current);
  const steps: string[] = [];

  for (const step of STEPS) {
    while (bytes > target) {
      const next = step.apply(current);
      if (!next) break;
      current = next;
      bytes = serializedCardBytes(current);
      if (steps[steps.length - 1] !== step.name) steps.push(step.name);
    }
    if (bytes <= target) break;
  }

  if (bytes > max) throw new BudgetError(`card is ${bytes} bytes after budgeting (cap ${max})`);
  return { card: current, bytes, steps };
}
