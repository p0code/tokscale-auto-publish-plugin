#!/usr/bin/env node
/**
 * Builds the p0code shop release bundle for @t3tools/plugin-tokscale-auto-publish:
 *   dist/plugin.mjs
 *   dist/manifest.json
 *   dist/tokscale-auto-publish-<version>.tgz  (root entries: manifest.json, plugin.mjs)
 *   dist/tokscale-auto-publish-<version>.tgz.sha256
 *   dist/SHA256SUMS.txt
 *
 * The bundle is self-contained: everything but `node:*` is bundled in. The packaged desktop app
 * inlines its own copies of `effect` and `@t3tools/plugin-api`, so there is nothing on disk for an
 * installed plugin to import.
 *
 * Usage:
 *   node scripts/build-bundle.mjs
 *   P0CODE_REPO=/path/to/p0code node scripts/build-bundle.mjs
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import util from "node:util";

const PLUGIN_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT_DIR = path.join(PLUGIN_DIR, "dist");

function findEsbuild() {
  const candidates = [
    process.env.ESBUILD_PATH,
    path.join(PLUGIN_DIR, "node_modules/esbuild/lib/main.js"),
    path.join(PLUGIN_DIR, "../../node_modules/.pnpm/node_modules/esbuild/lib/main.js"),
    process.env.P0CODE_REPO
      ? path.join(process.env.P0CODE_REPO, "node_modules/.pnpm/node_modules/esbuild/lib/main.js")
      : undefined,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return createRequire(import.meta.url)(candidate);
    }
  }
  try {
    return createRequire(import.meta.url)("esbuild");
  } catch {
    throw new Error(
      "Could not locate esbuild. Run inside a p0code checkout or set P0CODE_REPO / ESBUILD_PATH.",
    );
  }
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const pkg = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
const esbuild = findEsbuild();

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

const bundlePath = path.join(OUT_DIR, "plugin.mjs");
await esbuild.build({
  entryPoints: [path.join(PLUGIN_DIR, "src/index.ts")],
  outfile: bundlePath,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["node:*"],
});

// Load the built plugin.mjs from an empty folder, as the packaged app does, to prove it imports
// nothing but `node:*`, extract its exact manifest and check the installer's contract.
const stageDir = path.join(os.tmpdir(), `p0-tokscale-bundle-verify-${process.pid}-${Date.now()}`);
mkdirSync(stageDir, { recursive: true });
let manifest;
try {
  const stagedBundle = path.join(stageDir, "plugin.mjs");
  writeFileSync(stagedBundle, readFileSync(bundlePath));
  const imported = await import(`${pathToFileURL(stagedBundle).href}?t=${Date.now()}`);
  const exported = imported.default;
  if (
    typeof exported !== "object" ||
    exported === null ||
    !("manifest" in exported) ||
    !("start" in exported)
  ) {
    throw new Error("Bundled plugin.mjs default export is not a valid Plugin.");
  }
  if (typeof exported.start !== "object" || exported.start === null) {
    throw new Error("Bundled plugin.mjs default.start is not an Effect.");
  }
  manifest = exported.manifest;
  if (manifest.version !== pkg.version) {
    throw new Error(
      `Manifest version (${manifest.version}) disagrees with package.json (${pkg.version}).`,
    );
  }
  // Installed bundles must name the plugin API they target; 1 is PLUGIN_API_VERSION in p0code.
  if (manifest.apiVersion !== 1) {
    throw new Error(`Bundled manifest apiVersion must be 1, got ${String(manifest.apiVersion)}.`);
  }
  const roundTripped = JSON.parse(JSON.stringify(manifest));
  if (!util.isDeepStrictEqual(roundTripped, manifest)) {
    throw new Error("Manifest is not clean JSON round-trip equal.");
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

const manifestPath = path.join(OUT_DIR, "manifest.json");
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const tarballName = `tokscale-auto-publish-${manifest.version}.tgz`;
const tarballPath = path.join(OUT_DIR, tarballName);
execFileSync("tar", ["-czf", tarballPath, "-C", OUT_DIR, "manifest.json", "plugin.mjs"], {
  env: { ...process.env, COPYFILE_DISABLE: "1" },
  stdio: "inherit",
});

// Verify tarball entries have exact root names (no leading `./` or AppleDouble files).
const listing = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" })
  .trim()
  .split(/\r?\n/)
  .sort();
if (!util.isDeepStrictEqual(listing, ["manifest.json", "plugin.mjs"])) {
  throw new Error(`Unexpected tarball entries: ${JSON.stringify(listing)}`);
}

const tarballSha = sha256File(tarballPath);
const pluginSha = sha256File(bundlePath);
const manifestSha = sha256File(manifestPath);

writeFileSync(path.join(OUT_DIR, `${tarballName}.sha256`), `${tarballSha}  ${tarballName}\n`);
writeFileSync(
  path.join(OUT_DIR, "SHA256SUMS.txt"),
  [
    `${tarballSha}  ${tarballName}`,
    `${pluginSha}  plugin.mjs`,
    `${manifestSha}  manifest.json`,
    "",
  ].join("\n"),
);

console.log(`Built ${tarballPath}`);
console.log(`  size:   ${readFileSync(tarballPath).byteLength} bytes`);
console.log(`  sha256: ${tarballSha}`);
