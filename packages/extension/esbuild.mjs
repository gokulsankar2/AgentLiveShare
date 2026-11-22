// Bundle the extension and the als-mcp server it registers with Claude Code.
// `vscode` is provided by the editor at runtime; everything else is inlined,
// so the .vsix needs no node_modules.
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
};
await build({
  ...common,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.cjs",
  format: "cjs",
  external: ["vscode"],
});
// The CLI, for the Claude Code hooks (`als status --brief`, `als check`).
await build({
  ...common,
  entryPoints: ["../cli/src/index.ts"],
  outfile: "dist/als.js",
  format: "esm",
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
});
await build({
  ...common,
  entryPoints: ["../mcp-server/src/index.ts"],
  outfile: "dist/mcp.js",
  format: "esm",
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
});
