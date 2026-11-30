import { describe, expect, it } from "vitest";
import {
  isAbsolutePath,
  normalizePath,
  relativeInside,
  resolvePath,
  samePath,
  withoutSuffix,
} from "./paths.js";

// docs/ARCHITECTURE.md §2.1 "Windows paths". These run on macOS/Linux CI, so
// every Windows input here is a string, never something node:path produced.

describe("paths: normalizePath", () => {
  it("turns backslashes into / and upper-cases the drive letter", () => {
    expect(normalizePath("c:\\Users\\dev\\tasklane")).toBe("C:/Users/dev/tasklane");
    expect(normalizePath("C:/Users/dev/tasklane")).toBe("C:/Users/dev/tasklane");
  });

  it("drops duplicate separators and trailing slashes, and resolves . and ..", () => {
    expect(normalizePath("C:\\\\a\\\\b\\\\")).toBe("C:/a/b");
    expect(normalizePath("C:/a/./b/../c/")).toBe("C:/a/c");
    expect(normalizePath("/a//b/./c/")).toBe("/a/b/c");
    expect(normalizePath("server\\routes\\")).toBe("server/routes");
    expect(normalizePath("./a/b")).toBe("a/b");
  });

  it("keeps roots: /, a drive, and a UNC share, which .. can't climb above", () => {
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("c:\\")).toBe("C:/");
    expect(normalizePath("c:")).toBe("C:/");
    expect(normalizePath("C:\\..\\..\\x")).toBe("C:/x");
    expect(normalizePath("\\\\server\\share\\a\\..\\..\\..\\b")).toBe("//server/share/b");
    expect(normalizePath("")).toBe(".");
    expect(normalizePath("../a")).toBe("../a");
  });

  it("leaves POSIX paths as they were", () => {
    for (const p of ["/Users/dev/B.T.O. app", "/private/var/x", "/work/..foo/x", "a:b.txt"])
      expect(normalizePath(p)).toBe(p);
    expect(normalizePath("///a")).toBe("/a");
  });
});

describe("paths: absolute and resolve", () => {
  it("knows drive, UNC and POSIX paths are absolute", () => {
    for (const p of ["/a", "C:\\a", "c:/a", "\\\\server\\share"])
      expect(isAbsolutePath(p)).toBe(true);
    for (const p of ["a\\b", "./a", "C:a", "a:b.txt", ""]) expect(isAbsolutePath(p)).toBe(false);
  });

  it("resolves a relative path against a Windows or POSIX base", () => {
    expect(resolvePath("C:\\r\\client", "src\\a.ts")).toBe("C:/r/client/src/a.ts");
    expect(resolvePath("C:\\r\\client", "..\\a.ts")).toBe("C:/r/a.ts");
    expect(resolvePath("/r/client", "../a.ts")).toBe("/r/a.ts");
    expect(resolvePath("C:\\r", "d:\\x")).toBe("D:/x");
    expect(resolvePath("/r", "/etc/hosts")).toBe("/etc/hosts");
  });

  it("follows Windows rules for drive-relative and drive-less rooted paths", () => {
    // "D:x" is on D:, wherever D:'s current directory is; never inside a C: cwd.
    expect(resolvePath("C:\\r", "D:x.ts")).toBe("D:/x.ts");
    expect(resolvePath("C:\\r", "c:x.ts")).toBe("C:/r/x.ts");
    // "\x" is the root of the current drive.
    expect(resolvePath("C:\\r\\sub", "\\other\\x.ts")).toBe("C:/other/x.ts");
  });
});

describe("paths: relativeInside", () => {
  const ROOT = "C:/Users/dev/tasklane";

  it("matches a C:\\ path against a C:/ root, in either drive-letter case", () => {
    for (const p of [
      "C:\\Users\\dev\\tasklane\\server\\x.ts",
      "c:\\Users\\dev\\tasklane\\server\\x.ts",
      "c:/Users/dev/tasklane//server/x.ts",
    ])
      expect(relativeInside(ROOT, p)).toBe("server/x.ts");
    expect(relativeInside("c:\\Users\\dev\\tasklane\\", `${ROOT}/a.ts`)).toBe("a.ts");
    expect(relativeInside(ROOT, "c:\\Users\\dev\\tasklane\\")).toBe("");
  });

  it("compares the root of a Windows path ignoring case, and keeps the rest as spelled", () => {
    expect(relativeInside(ROOT, "c:\\users\\Dev\\TaskLane\\Server\\Tasks.ts")).toBe(
      "Server/Tasks.ts",
    );
    expect(relativeInside("//FileServer/Share/repo", "\\\\fileserver\\share\\repo\\a")).toBe("a");
  });

  it("drops anything outside: another drive, UNC, a sibling folder, a climb out", () => {
    for (const p of [
      "D:\\Users\\dev\\tasklane\\x.ts",
      "\\\\fileserver\\share\\Users\\dev\\tasklane\\x.ts",
      "\\\\?\\C:\\Users\\dev\\tasklane\\x.ts",
      "C:\\Users\\dev\\tasklane-old\\x.ts",
      "C:\\Users\\dev\\tasklane\\..\\x.ts",
      "C:\\Users\\dev",
      "/Users/dev/tasklane/x.ts",
      "Users\\dev\\tasklane\\x.ts",
    ])
      expect(relativeInside(ROOT, p)).toBeUndefined();
  });

  it("stays case-sensitive on POSIX", () => {
    expect(relativeInside("/work/widgets", "/work/Widgets/a.ts")).toBeUndefined();
    expect(relativeInside("/work/widgets", "/work/widgets/a.ts")).toBe("a.ts");
    expect(relativeInside("/work/widgets", "/work/widgets-old/a.ts")).toBeUndefined();
    expect(relativeInside("/work/widgets", "/work/widgets/..foo/a.ts")).toBe("..foo/a.ts");
    expect(relativeInside("/", "/a")).toBe("a");
    // macOS: /var and /private/var are different spellings to a pure helper.
    expect(relativeInside("/private/var/r", "/var/r/a")).toBeUndefined();
  });

  it("fails closed when either side isn't absolute", () => {
    expect(relativeInside("repo", "repo/a")).toBeUndefined();
    expect(relativeInside("/repo", "repo/a")).toBeUndefined();
  });
});

describe("paths: samePath and withoutSuffix", () => {
  it("compares two spellings of one directory", () => {
    expect(samePath("c:/Users/dev/r/.git", "C:\\Users\\dev\\r\\.git\\")).toBe(true);
    expect(samePath("C:/r/.git", "D:/r/.git")).toBe(false);
    expect(samePath("/r/.git", "/R/.git")).toBe(false);
    expect(samePath("/r", "/r/sub")).toBe(false);
  });

  it("removes a trailing subdirectory, matching whole segments", () => {
    expect(withoutSuffix("C:\\r\\Client\\src", "client/src")).toBe("C:/r");
    expect(withoutSuffix("C:\\client", "client")).toBe("C:/");
    expect(withoutSuffix("/sub", "sub")).toBe("/");
    expect(withoutSuffix("/r/a/src", "src")).toBe("/r/a");
    expect(withoutSuffix("/r/mysrc", "src")).toBeUndefined();
    expect(withoutSuffix("/r/SRC", "src")).toBeUndefined();
    expect(withoutSuffix("/src", "r/src")).toBeUndefined();
  });
});
