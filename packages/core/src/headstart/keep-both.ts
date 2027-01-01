// Head Start — docs/ARCHITECTURE.md §2.6. Conflicts that need no thought: both
// sides only added lines at the same place, such as two rules at the end of a
// stylesheet. Anything in doubt is left to the agent.

/** Names, also those with a dash in them as in CSS. */
const NAME = /[A-Za-z_$][\w$-]{2,59}/g;
/** Where a missing comma breaks the file, or a tool writes it. */
const NEVER = /(?:\.(?:json|lock|sum)|(?:^|\/)pnpm-lock\.yaml)$/i;
/** Safe as a pattern in a git attributes file. */
const PLAIN_PATH = /^[\w@+-][\w./@+-]*$/;
const STYLES = /\.(?:css|scss|sass|less)$/i;
/** `display: flex;` names nothing that is new, unlike `.card {` and `--gap: 1rem;`. */
const DECLARATION = /^\s*-?[a-z][a-z-]*:\s[^{]*$/;

interface Hunk {
  ours: string[];
  base: string[];
  theirs: string[];
}
const MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?: |$)/;
const ORDER = ["ours", "base", "theirs"] as const;

/** The conflicts in a file merged with `merge.conflictStyle=diff3`, or undefined when they can't be told apart for sure. */
function hunksOf(merged: string): Hunk[] | undefined {
  const hunks: Hunk[] = [];
  let open: Hunk | undefined;
  let part = 0;
  for (const line of merged.split("\n")) {
    const marker = MARKER.test(line) ? line[0] : undefined;
    if (!marker) {
      if (open) open[ORDER[part] ?? "theirs"].push(line);
    } else if (marker === (open ? "|=>"[part] : "<")) {
      if (!open) {
        open = { ours: [], base: [], theirs: [] };
        part = 0;
      } else if (++part === ORDER.length) {
        hunks.push(open);
        open = undefined;
      }
    } else return undefined;
  }
  return open ? undefined : hunks;
}

const count = (text: string, char: string) => text.split(char).length;
/** Whole blocks, not one that starts here and ends in lines both sides share. */
const isWhole = (lines: string[]) => {
  const text = lines.join("\n");
  return ["{}", "()", "[]"].every(([a = "", b = ""]) => count(text, a) === count(text, b));
};
const indent = (line: string) => line.search(/\S/);
/** The lines with words in them that aren't inside another one. */
function outerLines(lines: string[]): string[] {
  const filled = lines.filter((l) => /\w/.test(l));
  const least = Math.min(...filled.map(indent));
  return filled.filter((l) => indent(l) === least).map((l) => l.trim());
}
const overlap = <T>(a: Iterable<T>, b: Iterable<T>) => {
  const other = new Set(b);
  return [...a].some((x) => other.has(x));
};

/**
 * Whether a file with conflicts is right with the lines of both sides, ours
 * first. Not when they changed the same lines, and not when they add the same
 * name or line: then they may have built the same thing twice. `merged` is the
 * file with diff3 conflict markers, `base` what both started from.
 */
export function canKeepBoth(path: string, merged: string, base: string | undefined): boolean {
  // Without a base both added the whole file.
  if (base === undefined || NEVER.test(path) || !PLAIN_PATH.test(path)) return false;
  const hunks = hunksOf(merged);
  if (!hunks?.length) return false;
  const known = new Set(base.match(NAME));
  const newNames = (lines: string[]) =>
    lines
      .filter((l) => !(STYLES.test(path) && DECLARATION.test(l)))
      .flatMap((l) => l.match(NAME) ?? [])
      .filter((w) => !known.has(w));
  return (
    hunks.every(
      (h) =>
        !h.base.join("").trim() &&
        isWhole(h.ours) &&
        isWhole(h.theirs) &&
        !overlap(outerLines(h.ours), outerLines(h.theirs)),
    ) &&
    !overlap(
      hunks.flatMap((h) => newNames(h.ours)),
      hunks.flatMap((h) => newNames(h.theirs)),
    )
  );
}

/** Lines for a git attributes file that make a merge keep both sides' lines in these files. */
export const keepBothAttributes = (paths: readonly string[]): string =>
  paths
    .filter((p) => PLAIN_PATH.test(p))
    .map((p) => `/${p} merge=union\n`)
    .join("");
