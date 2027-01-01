// Head Start — docs/ARCHITECTURE.md §2.6. Which names one side's change took
// away that the other side's new code uses. Git merges such changes without a
// conflict, and the result doesn't work. Knows words, not languages.

const WORD = /[A-Za-z_$][\w$]{2,59}/g;
/** Once can be a comment or a moved line. A name that is really gone was at least defined and used. */
const MIN_REMOVED = 2;
const MAX_CANDIDATES = 60;

export type Counts = ReadonlyMap<string, number>;

/** How often each word occurs. */
export function countWords(text: string): Counts {
  const counts = new Map<string, number>();
  for (const [word] of text.matchAll(WORD)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

function changed(diff: string, sign: "+" | "-"): Counts {
  const lines = diff.split("\n").filter((l) => l[0] === sign && !l.startsWith(sign.repeat(3)));
  return countWords(lines.join("\n"));
}

/**
 * Words in the lines `user` adds that `remover` removes more often than it adds
 * them, with how often it removes them, most first. Both are unified diffs
 * from the same commit.
 */
export function removedWords(user: string, remover: string): Counts {
  const used = changed(user, "+");
  const [removed, added] = [changed(remover, "-"), changed(remover, "+")];
  return new Map(
    [...removed]
      .filter(([w, n]) => n >= MIN_REMOVED && n > (added.get(w) ?? 0) && used.has(w))
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_CANDIDATES),
  );
}

/**
 * Of those, the ones that mostly disappeared, given how often each is `left`.
 * Some stay: in code that reads old data, or because something else has the
 * same name.
 */
export const goneWords = (removed: Counts, left: Counts): string[] =>
  [...removed].filter(([w, n]) => (left.get(w) ?? 0) * 2 <= n).map(([w]) => w);
