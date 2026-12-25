// Signs the one .mcpb in the working directory and verifies the signature. semantic-release runs this before it commits,
// tags or publishes anything, so a release that cannot be signed never exists.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

function fail(message) {
  console.error(message);
  process.exit(1);
}

const repository = process.env.GITHUB_REPOSITORY;
if (!repository) fail("GITHUB_REPOSITORY is not set. Only the release workflow can sign: the certificate names that workflow.");

const bundles = fs.readdirSync(process.cwd()).filter((name) => name.endsWith(".mcpb"));
if (bundles.length !== 1) fail(`Expected exactly one .mcpb to sign, found ${bundles.length}: ${bundles.join(", ") || "none"}`);
const [bundle] = bundles;
const signature = `${bundle}.sig`;
const certificate = `${bundle}.pem`;

const cosign = (...args) => {
  try {
    execFileSync("cosign", args, { stdio: "inherit" });
  } catch (err) {
    fail(`cosign ${args[0]} failed: ${err.message}`);
  }
};

// Keyless signing; the signature is recorded in the Rekor transparency log.
cosign("sign-blob", "--yes", "--output-signature", signature, "--output-certificate", certificate, bundle);

// @semantic-release/github only logs an asset it cannot read, so check here that both files have content.
for (const file of [signature, certificate]) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) fail(`cosign reported success but left no ${file}`);
}

// Keep this identity in sync with README "Verifying a release".
const escaped = repository.replaceAll(".", "\\.");
cosign(
  "verify-blob",
  "--certificate", certificate,
  "--signature", signature,
  "--certificate-identity-regexp", `^https://github\\.com/${escaped}/\\.github/workflows/release\\.yml@refs/heads/main$`,
  "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com",
  bundle,
);
console.log(`Signed ${bundle}.`);
