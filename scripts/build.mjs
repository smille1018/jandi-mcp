// Builds two self-contained files into dist/:
//   jandi-mcp.mjs  - MCP server shell (tool list, setup command)
//   jandi-core.mjs - tool logic, hot-reloaded by the shell when the file changes
import { build } from "esbuild";

const banner = { js: 'import{createRequire as __cr}from"module";const require=__cr(import.meta.url);' };
const common = { bundle: true, platform: "node", format: "esm", target: "node18", banner, logLevel: "warning", legalComments: "none" };

await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/jandi-mcp.mjs" });
await build({ ...common, entryPoints: ["src/core.ts"], outfile: "dist/jandi-core.mjs" });
console.log("built dist/jandi-mcp.mjs, dist/jandi-core.mjs");
