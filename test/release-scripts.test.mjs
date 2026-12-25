// The release must be signed before anything is published, and each release script must refuse what it exists to refuse.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "release-scripts-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));

/** Runs a release script in `cwd` and resolves to its exit code and combined output. */
function run(script, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "scripts", script), ...args], { cwd, env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

function tempDir(version) {
  const dir = fs.mkdtempSync(path.join(base, "case-"));
  if (version) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  return dir;
}

test("signing comes after the bundle and before the commit, the tag and the upload", () => {
  const { release } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const names = release.plugins.map((plugin) => [plugin].flat()[0]);
  const options = Object.fromEntries(release.plugins.map((plugin) => [plugin].flat()));
  // Plugins prepare in this order: exec signs, then git commits and pushes.
  assert.ok(names.indexOf("@semantic-release/exec") < names.indexOf("@semantic-release/git"));
  assert.equal(options["@semantic-release/exec"].verifyReleaseCmd, "node scripts/check-next-version.mjs ${nextRelease.version}");
  const steps = options["@semantic-release/exec"].prepareCmd.split(" && ");
  assert.equal(steps.at(-1), "node scripts/sign-bundle.mjs");
  assert.ok(steps.includes("npm run bundle"));
  assert.deepEqual(options["@semantic-release/github"].assets.map((asset) => asset.path), ["*.mcpb", "*.mcpb.sig", "*.mcpb.pem"]);

  const workflow = fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
  const order = ["sigstore/cosign-installer@", "run: npx semantic-release", "run: node scripts/check-release.mjs"].map((s) => workflow.indexOf(s));
  assert.ok(order.every((at) => at > 0));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  // A condition on the last check would let an unfinished release go green again.
  assert.doesNotMatch(workflow.slice(workflow.lastIndexOf("- name:")), /^\s*if:/m);
});

// `cosign` here is Node under another name: `cosign sign-blob …` runs sign-blob.js from the working directory.
const bin = path.join(base, "bin");
fs.mkdirSync(bin);
const cosign = path.join(bin, process.platform === "win32" ? "cosign.exe" : "cosign");
if (process.platform === "win32") fs.copyFileSync(process.execPath, cosign);
else fs.symlinkSync(process.execPath, cosign);

const WRITES_BOTH = `
const fs = require("node:fs");
const value = (name) => process.argv[process.argv.indexOf(name) + 1];
fs.writeFileSync(value("--output-signature"), "signature");
fs.writeFileSync(value("--output-certificate"), "certificate");
`;

function sign({ bundles = ["remotion-viz-9.9.9.mcpb"], signer = WRITES_BOTH, verifier = "" }) {
  const dir = tempDir();
  for (const name of bundles) fs.writeFileSync(path.join(dir, name), "bundle");
  fs.writeFileSync(path.join(dir, "sign-blob.js"), signer);
  fs.writeFileSync(path.join(dir, "verify-blob.js"), `require("node:fs").writeFileSync("verified.json", JSON.stringify(process.argv.slice(2)));${verifier}`);
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
  const env = { [pathKey]: bin + path.delimiter + process.env[pathKey], GITHUB_REPOSITORY: "owner/some.repo" };
  return run("sign-bundle.mjs", [], dir, env).then((result) => ({ ...result, dir }));
}

test("the bundle is signed, and the signature is checked against this repository's release workflow", async () => {
  const { code, output, dir } = await sign({});
  assert.equal(code, 0, output);
  const args = JSON.parse(fs.readFileSync(path.join(dir, "verified.json"), "utf8"));
  const identity = new RegExp(args[args.indexOf("--certificate-identity-regexp") + 1]);
  const workflow = "https://github.com/owner/some.repo/.github/workflows/release.yml@refs/heads/";
  assert.match(`${workflow}main`, identity);
  for (const other of [`${workflow}main2`, `${workflow}dev`, `${workflow}main`.replace("some.repo", "someXrepo")]) assert.doesNotMatch(other, identity);
  assert.equal(args.at(-1), "remotion-viz-9.9.9.mcpb");
});

for (const [name, setup, message] of [
  ["cosign cannot sign", { signer: "process.exit(1)" }, /cosign sign-blob failed/],
  ["cosign signs nothing", { signer: "" }, /left no remotion-viz-9\.9\.9\.mcpb\.sig/],
  ["the certificate is empty", { signer: WRITES_BOTH.replace('"certificate")', '"")') }, /left no remotion-viz-9\.9\.9\.mcpb\.pem/],
  ["the signature does not verify", { verifier: "process.exit(1)" }, /cosign verify-blob failed/],
  ["there is no bundle", { bundles: [] }, /found 0/],
  ["there are two bundles", { bundles: ["a.mcpb", "b.mcpb"] }, /found 2/],
]) {
  test(`signing fails when ${name}`, async () => {
    const { code, output } = await sign(setup);
    assert.equal(code, 1, output);
    assert.match(output, message);
  });
}

test("only a version above the stated one may be released", async () => {
  for (const [next, stated] of [["1.2.4", "1.2.3"], ["1.10.0", "1.9.9"], ["2.0.0", "1.99.99"]]) {
    const { code, output } = await run("check-next-version.mjs", [next], tempDir(stated));
    assert.equal(code, 0, output);
  }
  const equal = await run("check-next-version.mjs", ["1.2.3"], tempDir("1.2.3"));
  assert.equal(equal.code, 1);
  assert.match(equal.output, /an earlier release run stopped halfway, or the tag was deleted/);
  const lower = await run("check-next-version.mjs", ["1.0.0"], tempDir("1.2.3"));
  assert.equal(lower.code, 1);
  assert.match(lower.output, /Put the tag v1\.2\.3 back on the commit that released it/);
  for (const bad of [[], ["1.2"], ["v1.2.4"]]) assert.equal((await run("check-next-version.mjs", bad, tempDir("1.2.3"))).code, 1);
});

/** Runs check-release.mjs in a repository with `tags`, against a stand-in GitHub that states `main` and has `releases`. */
async function check({ checkout = "1.2.3", main = "1.2.3", tags = [], releases, status = 200 }) {
  const dir = tempDir(checkout);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  git("init", "-q");
  if (tags.length > 0) git("commit", "-q", "--allow-empty", "-m", "c");
  for (const tag of tags) git("update-ref", `refs/tags/${tag}`, "HEAD");
  const server = http.createServer((req, res) => {
    const tag = req.url.match(/^\/repos\/owner\/repo\/releases\/tags\/v(.+)$/)?.[1];
    const body = tag ? releases[tag] : req.url === "/repos/owner/repo/contents/package.json?ref=main" ? { version: main } : undefined;
    res.writeHead(body ? status : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const env = { GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "test" };
    return await run("check-release.mjs", [], dir, env);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const release = (version, change = {}) => ({
  assets: ["", ".sig", ".pem"].map((ext) => ({ name: `remotion-viz-${version}.mcpb${ext}`, state: "uploaded", size: 1, ...change[ext] })),
});

test("a release with its bundle, signature and certificate passes, whatever older tags lack", async () => {
  const tags = ["v1.2.3", "v1.2.2", "v1", "other"];
  const { code, output } = await check({ tags, releases: { "1.2.3": release("1.2.3") } });
  assert.equal(code, 0, output);
});

for (const [name, setup, message] of [
  ["is not public", { releases: {} }, /v1\.2\.3: there is no published release/],
  ["lacks its signature", { releases: { "1.2.3": release("1.2.3", { ".sig": { name: "other" } }) } }, /lacks remotion-viz-1\.2\.3\.mcpb\.sig\./],
  ["has a half-uploaded bundle", { releases: { "1.2.3": release("1.2.3", { "": { state: "starter" } }) } }, /lacks remotion-viz-1\.2\.3\.mcpb\./],
  ["has an empty certificate", { releases: { "1.2.3": release("1.2.3", { ".pem": { size: 0 } }) } }, /lacks remotion-viz-1\.2\.3\.mcpb\.pem\./],
  // The checkout is an older commit here, as when a failed job is re-run.
  ["is unfinished on main", { main: "1.2.4", releases: { "1.2.3": release("1.2.3") } }, /v1\.2\.4: there is no published release/],
  ["is unfinished in the checkout", { checkout: "1.2.4", releases: { "1.2.3": release("1.2.3") } }, /v1\.2\.4: there is no published release/],
  // Its version commit was undone, but its tag stayed. 1.2.10 also needs a comparison by number.
  ["has only a tag", { tags: ["v1.2.9", "v1.2.10"], releases: { "1.2.3": release("1.2.3"), "1.2.9": release("1.2.9") } }, /v1\.2\.10: there is no published release/],
  ["cannot be read", { releases: { "1.2.3": release("1.2.3") }, status: 500 }, /HTTP 500/],
]) {
  test(`the workflow fails when the stated release ${name}`, async () => {
    const { code, output } = await check(setup);
    assert.equal(code, 1, output);
    assert.match(output, message);
  });
}
