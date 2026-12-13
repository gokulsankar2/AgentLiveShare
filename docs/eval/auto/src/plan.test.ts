import { describe, expect, it } from "vitest";
import { parseAuthStatus, redactPromptArg } from "./plan.ts";

describe("plan helpers", () => {
  it("redacts the prompt", () => {
    expect(redactPromptArg(["-p", "secret text", "--model", "m"])).toEqual([
      "-p",
      "<prompt: 11 chars>",
      "--model",
      "m",
    ]);
    expect(redactPromptArg(["--model", "m"])).toEqual(["--model", "m"]);
  });
  it("parses auth status", () => {
    expect(parseAuthStatus('{"loggedIn":true}')).toBe(true);
    expect(parseAuthStatus('{"loggedIn":false}')).toBe(false);
    expect(parseAuthStatus("Not logged in")).toBe(false);
  });
});
