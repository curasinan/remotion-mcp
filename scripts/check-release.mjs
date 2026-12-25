// Fails unless every version this repository claims to have released is public with its bundle, signature and certificate.
// Without this, re-running a release job that stopped halfway finds nothing to do and passes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = process.env;
const api = process.env.GITHUB_API_URL || "https://api.github.com";
if (!repository || !token) {
  console.error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set.");
  process.exit(1);
}

async function get(route, accept = "application/vnd.github+json") {
  const res = await fetch(`${api}/repos/${repository}/${route}`, {
    headers: { accept, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${route}: HTTP ${res.status}`);
  return res.json();
}

/** What is wrong with the release of `version`, or null. */
async function problem(version) {
  const release = await get(`releases/tags/v${version}`);
  if (!release) return "there is no published release (look for a leftover draft)";
  const bundle = `remotion-viz-${version}.mcpb`;
  const uploaded = release.assets.filter((asset) => asset.state === "uploaded" && asset.size > 0).map((asset) => asset.name);
  const missing = [bundle, `${bundle}.sig`, `${bundle}.pem`].filter((name) => !uploaded.includes(name));
  return missing.length > 0 ? `the release lacks ${missing.join(", ")}` : null;
}

const checkout = JSON.parse(fs.readFileSync("package.json", "utf8"));
const main = await get("contents/package.json?ref=main", "application/vnd.github.raw+json");
if (!main) throw new Error("package.json was not found on main");

// The checkout has the version a release run has just set; main has it when an older commit's run is repeated. The newest
// tag is left over when a version commit was undone without deleting its tag.
const newestTag = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], { encoding: "utf8" })
  .split(/\r?\n/)
  .find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
const versions = new Set([checkout.version, main.version, ...(newestTag ? [newestTag.slice(1)] : [])]);
for (const version of versions) {
  const wrong = await problem(version);
  if (wrong) {
    console.error(`v${version}: ${wrong}. See "Recovering a failed release" in docs/CI.md.`);
    process.exitCode = 1;
  } else {
    console.log(`v${version}: published with its bundle, signature and certificate.`);
  }
}
