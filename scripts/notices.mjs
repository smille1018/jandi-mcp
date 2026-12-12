// Lists every npm package that ends up inside dist/ with its license, for THIRD_PARTY_NOTICES.md.
import { build } from "esbuild";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const pkgs = new Map();
for (const entry of ["src/index.ts", "src/core.ts"]) {
  const r = await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent", outfile: "x.mjs" });
  for (const input of Object.keys(r.metafile.inputs)) {
    const m = input.match(/^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//);
    if (!m) continue;
    const pj = path.join(m[1], "package.json");
    if (!existsSync(pj)) continue;
    const j = JSON.parse(readFileSync(pj, "utf8"));
    pkgs.set(j.name, { version: j.version, license: typeof j.license === "string" ? j.license : j.license?.type || "see package", repo: (j.repository?.url || j.repository || j.homepage || "").toString().replace(/^git\+/, "").replace(/\.git$/, "") });
  }
}
const rows = [...pkgs.entries()].sort(([a], [b]) => a.localeCompare(b));
const md = [
  "# Third-party notices",
  "",
  "The prebuilt files in `dist/` (and in GitHub Releases) bundle the open-source packages below.",
  "Each package remains under its own license; the full license texts ship with each package on npm and in its repository.",
  "",
  "pdf.js character maps (`pdfjs-dist/cmaps`) are embedded to read Korean/CJK PDFs. pdf.js is licensed under the Apache License 2.0.",
  "",
  "| Package | Version | License | Source |",
  "| --- | --- | --- | --- |",
  ...rows.map(([n, v]) => `| ${n} | ${v.version} | ${v.license} | ${v.repo} |`),
  "",
  "`jszip` is dual-licensed (MIT OR GPL-3.0-or-later); this project uses it under the MIT license.",
  "",
];
writeFileSync("THIRD_PARTY_NOTICES.md", md.join("\n"));
console.log(rows.map(([n, v]) => `${n} ${v.license}`).join("\n"));
