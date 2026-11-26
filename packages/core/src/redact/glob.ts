// Minimal gitignore-style glob matching for neverSyncPaths (§2.3 layer 5).
// `**` spans directories, `*` and `?` stay within one segment. A pattern with
// no `/` matches the basename at any depth (".env*" matches "app/.env.local").
//
// Globs come from team config any teammate can write, so they are NOT compiled
// to a JS regex: `*a*a*a*b` would backtrack polynomially (exponentially in the
// number of stars). Matching is a dynamic program over (path index, token
// index): O(path length × glob length), whatever the glob looks like.

type Token =
  | { t: "lit"; c: string }
  /** `?`: one character, not `/`. */
  | { t: "one" }
  /** `*`: any run within one segment. */
  | { t: "star" }
  /** `**` (not followed by `/`): any run, across segments. */
  | { t: "globstar" }
  /** `**\/`: nothing, or any run ending in `/`. */
  | { t: "globstarDir" };

function tokenize(glob: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        out.push({ t: slash ? "globstarDir" : "globstar" });
        i += slash ? 2 : 1;
      } else {
        out.push({ t: "star" });
      }
    } else if (c === "?") {
      out.push({ t: "one" });
    } else {
      out.push({ t: "lit", c });
    }
  }
  return out;
}

/**
 * Case-insensitive equality of two UTF-16 units. Compared unit by unit (never
 * by lower-casing the whole path: "İ" lower-cases to two units, which would
 * shift every index), and equal if either the upper- or lower-case forms
 * agree, so it accepts at least everything the old `/i` regex did ("σ"/"ς").
 */
function sameChar(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();
}

/**
 * Case-insensitive match of `p` against pre-tokenized `toks`. With
 * `prefixAtSegment`, a match of any prefix that ends at a segment boundary
 * (before a "/" or at the end) counts: one O(n·m) pass instead of re-matching
 * every ancestor path.
 */
function matchTokens(toks: readonly Token[], p: string, prefixAtSegment = false): boolean {
  const n = p.length;
  const m = toks.length;
  // ok[j]: p[i..] matches toks[j..]; dir[j]: p[i..] = (run ending in "/") + match of toks[j+1..].
  // Rows for i+1 ("next") and i ("cur"), filled from the end of the path backwards.
  let nextOk = new Uint8Array(m + 1);
  let nextDir = new Uint8Array(m + 1);
  let curOk = new Uint8Array(m + 1);
  let curDir = new Uint8Array(m + 1);
  for (let i = n; i >= 0; i--) {
    const ch = i < n ? p[i] : undefined;
    curOk[m] = i === n || (prefixAtSegment && ch === "/") ? 1 : 0;
    curDir[m] = 0;
    for (let j = m - 1; j >= 0; j--) {
      const tok = toks[j] as Token;
      let ok = 0;
      let dir = 0;
      switch (tok.t) {
        case "lit":
          ok = ch !== undefined && sameChar(ch, tok.c) ? (nextOk[j + 1] as number) : 0;
          break;
        case "one":
          ok = ch !== undefined && ch !== "/" ? (nextOk[j + 1] as number) : 0;
          break;
        case "star":
          ok = curOk[j + 1] || (ch !== undefined && ch !== "/" ? (nextOk[j] as number) : 0);
          break;
        case "globstar":
          ok = curOk[j + 1] || (ch !== undefined ? (nextOk[j] as number) : 0);
          break;
        case "globstarDir":
          if (ch !== undefined) dir = (ch === "/" && nextOk[j + 1]) || (nextDir[j] as number);
          ok = curOk[j + 1] || dir;
          break;
      }
      curOk[j] = ok;
      curDir[j] = dir;
    }
    [nextOk, curOk] = [curOk, nextOk];
    [nextDir, curDir] = [curDir, nextDir];
  }
  return nextOk[0] === 1;
}

/** Whole-path, case-insensitive glob match (no basename or prefix rules). */
export function globMatch(glob: string, path: string): boolean {
  return matchTokens(tokenize(glob), path);
}

/**
 * A claim glob (§2.4): anchored at the repo root, unlike neverSyncPaths, so
 * `README.md` claims the top-level README only, not every README in the repo
 * (review, Nov 2026). A glob also claims everything below a directory it
 * matches (`src/auth` covers `src/auth/refresh.ts`). Case-insensitive.
 */
export function matchesClaimGlob(path: string, glob: string): boolean {
  const clean = path.replaceAll("\\", "/").replace(/^\.?\//, "");
  const pattern = glob.replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!pattern) return false;
  return matchTokens(tokenize(pattern), clean, true);
}

/**
 * Case-insensitive (`.ENV` is still a secret file), backslashes count as
 * separators, and a pattern also matches as a directory prefix
 * (`secrets` and `secrets/` both cover `secrets/prod/db.txt`).
 */
export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  const clean = path.replaceAll("\\", "/").replace(/^\.?\//, "");
  const segments = clean.split("/");
  return globs.some((g) => {
    const pattern = g
      .replaceAll("\\", "/")
      .replace(/^\.?\//, "")
      .replace(/\/+$/, "");
    if (!pattern) return false;
    const toks = tokenize(pattern);
    if (!pattern.includes("/")) return segments.some((s) => matchTokens(toks, s));
    // Anchored pattern: the path itself or any ancestor directory may match.
    return matchTokens(toks, clean, true);
  });
}
