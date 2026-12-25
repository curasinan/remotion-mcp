// Refuses a release at or below the version package.json already states, and says what that points to.
import fs from "node:fs";

const next = process.argv[2] ?? "";
const current = JSON.parse(fs.readFileSync("package.json", "utf8")).version;

const parse = (version) => {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error(`Expected a plain x.y.z version, got "${version}".`);
    process.exit(1);
  }
  return version.split(".").map(Number);
};
const [a, b] = [parse(next), parse(current)];
const order = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

if (order <= 0) {
  console.error(
    `Refusing to release ${next}: package.json already states ${current}.\n` +
      (order === 0
        ? `That version has no tag: an earlier release run stopped halfway, or the tag was deleted. The two need different repairs.\n`
        : `semantic-release counts from git tags, so this would be a downgrade. Put the tag v${current} back on the commit that ` +
          `released it, then re-run.\n`) +
      `See "Recovering a failed release" in docs/CI.md.`,
  );
  process.exit(1);
}
