// Path comparison for every OS — docs/ARCHITECTURE.md §2.1 "Windows paths".
//
// On Windows, git prints `C:/Users/…` while Claude Code records `C:\Users\…`
// (and VS Code may say `c:`), so node:path's posix functions saw a file inside
// the repo as outside it. These helpers take any of those spellings, on any
// host OS (the sync logic is tested on macOS with Windows input, so node:path's
// platform-dependent functions can't be used). Pure string work: nothing here
// touches the filesystem, so symlinks (macOS /var vs /private/var) stay two
// spellings.
//
// Roots: "/" (POSIX), "X:/" (a drive, letter upper-cased) and "//" (a UNC
// share). Under a drive or UNC root, names compare ignoring case, as Windows
// does; POSIX paths stay case-sensitive. A POSIX filename containing "\" is
// read as two segments, and a "//x" path as a UNC one.

interface Parsed {
  /** "/", "C:/", "//", or "" for a relative path. */
  root: string;
  /** A drive or UNC path: compared case-insensitively. */
  windows: boolean;
  segments: string[];
}

const DRIVE_ROOT = /^([A-Za-z]):(?=\/|$)/;
/** `D:file`: relative to drive D:'s own current directory. */
const DRIVE_RELATIVE = /^([A-Za-z]):(?=[^/])/;
/** Segments of a UNC root ("server", "share") that ".." can't remove. */
const UNC_ROOT_SEGMENTS = 2;

function parse(path: string): Parsed {
  let rest = path.replaceAll("\\", "/");
  let root = "";
  let windows = false;
  let keep = 0;
  const drive = DRIVE_ROOT.exec(rest);
  if (drive) {
    root = `${(drive[1] as string).toUpperCase()}:/`;
    windows = true;
    rest = rest.slice(2);
  } else if (/^\/\/(?!\/)./.test(rest)) {
    root = "//";
    windows = true;
    keep = UNC_ROOT_SEGMENTS;
  } else if (rest.startsWith("/")) {
    root = "/";
  }
  const segments: string[] = [];
  for (const s of rest.split("/")) {
    if (s === "" || s === ".") continue;
    if (s !== "..") segments.push(s);
    else if (segments.length > keep && segments[segments.length - 1] !== "..") segments.pop();
    else if (!root) segments.push(s);
  }
  return { root, windows, segments };
}

const format = (p: Parsed) => p.root + p.segments.join("/") || ".";

/**
 * One spelling of a path, for comparison and display: "\" becomes "/", the
 * drive letter is upper-cased, duplicate separators, trailing slashes, "." and
 * ".." are resolved. A relative path stays relative.
 */
export function normalizePath(path: string): string {
  return format(parse(path));
}

export function isAbsolutePath(path: string): boolean {
  return parse(path).root !== "";
}

/** `path` as seen from the directory `base`, normalized (like path.resolve, for either OS). */
export function resolvePath(base: string, path: string): string {
  const p = parse(path);
  const b = parse(base);
  const drive = b.root.endsWith(":/") ? b.root.slice(0, 2) : undefined;
  if (p.root) {
    // On Windows "\x" is the root of the current drive.
    if (p.root === "/" && drive) return format({ ...p, root: `${drive}/`, windows: true });
    return format(p);
  }
  const forward = path.replaceAll("\\", "/");
  const other = drive ? DRIVE_RELATIVE.exec(forward) : null;
  if (other) {
    const letter = `${(other[1] as string).toUpperCase()}:`;
    const tail = forward.slice(2);
    return normalizePath(letter === drive ? `${base}/${tail}` : `${letter}/${tail}`);
  }
  return normalizePath(`${base}/${forward}`);
}

const sameName = (a: string, b: string, windows: boolean) =>
  a === b || (windows && a.toLowerCase() === b.toLowerCase());

/**
 * `path` relative to `root`, with "/" separators: "" for the root itself, and
 * undefined when it's outside (another folder, drive or share) or either side
 * isn't absolute. The part below the root keeps the spelling `path` gave it.
 */
export function relativeInside(root: string, path: string): string | undefined {
  const r = parse(root);
  const p = parse(path);
  if (!r.root || !p.root || !sameName(r.root, p.root, r.windows)) return undefined;
  const inside = r.segments.every((s, i) => {
    const other = p.segments[i];
    return other !== undefined && sameName(s, other, r.windows);
  });
  return inside ? p.segments.slice(r.segments.length).join("/") : undefined;
}

/** The same directory, however each side spells it. Both must be absolute. */
export function samePath(a: string, b: string): boolean {
  return relativeInside(a, b) === "";
}

/**
 * The directory that `suffix` (a relative path) was reached from: `path` minus
 * those trailing segments, or undefined when `path` doesn't end in them.
 */
export function withoutSuffix(path: string, suffix: string): string | undefined {
  const p = parse(path);
  const tail = parse(suffix).segments;
  const keep = p.segments.length - tail.length;
  if (keep < 0 || !tail.every((s, i) => sameName(s, p.segments[keep + i] as string, p.windows)))
    return undefined;
  return format({ ...p, segments: p.segments.slice(0, keep) });
}
