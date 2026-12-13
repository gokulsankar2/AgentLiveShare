import { describe, expect, it } from "vitest";
import { decodeArgs, encodeArgs } from "./daemon-host.ts";

describe("daemon-host argument encoding", () => {
  it("round-trips any argument list, spaces and unicode included", () => {
    const args = ["daemon", "--repo-root", "/Users/a b/c", "--login", "ünï"];
    expect(decodeArgs(encodeArgs(args))).toEqual(args);
  });
  it("is URL-safe: no characters a shell would need quoted", () => {
    expect(encodeArgs(["--repo", "o/n?x=1&y"])).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it("rejects anything but a JSON array of strings", () => {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    expect(() => decodeArgs(enc({ a: 1 }))).toThrow(/array of strings/);
    expect(() => decodeArgs(enc(["ok", 2]))).toThrow(/array of strings/);
    expect(() => decodeArgs("%%%")).toThrow();
  });
});
