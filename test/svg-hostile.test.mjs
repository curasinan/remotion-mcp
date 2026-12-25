// A hostile SVG of the maximum accepted size must be answered quickly, whatever its shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { MAX_SOURCE_BYTES } from "../dist/constants.js";

// Each case takes under a second. The quadratic code this guards against needs over ten minutes.
const DEADLINE_MS = 20_000;

const ROOT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"';

/** head + unit repeated + tail, as long as the tools accept. */
function fill(head, unit, tail = "") {
  const count = Math.floor((MAX_SOURCE_BYTES - head.length - tail.length) / unit.length);
  return head + unit.repeat(count) + tail;
}

function manyAttributes() {
  const names = [];
  for (let i = 0, length = 0; length < MAX_SOURCE_BYTES - 100; i++) {
    names.push(` a${i}`);
    length += names[i].length;
  }
  return `${ROOT}${names.join("")}></svg>`;
}

/** Validates in a child process: a timer in this process cannot fire while the event loop is blocked. */
function validateInChild(source) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { validateSvg } from ${JSON.stringify(new URL("../dist/services/svg.js", import.meta.url).href)};
    const { valid, issues } = validateSvg(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify({ valid, codes: issues.map((issue) => issue.code) }));
  `], { input: source, encoding: "utf8", timeout: DEADLINE_MS, killSignal: "SIGKILL" });

  assert.notEqual(child.error?.code, "ETIMEDOUT", `validateSvg gave no answer within ${DEADLINE_MS} ms`);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

// Well formed, however long the whitespace is, so these must also be reported as valid.
const WELL_FORMED = {
  "spaces before >": fill(ROOT, " ", "></svg>"),
  "newlines before />": fill(`${ROOT}><g`, "\n", "/></svg>"),
  "spaces before an attribute": fill(`${ROOT}><g`, " ", 'id="a"/></svg>'),
  "spaces around =": fill(`${ROOT}><g id`, " ", '= "a"/></svg>'),
};

const MALFORMED = {
  "spaces after an = with no value": fill(`${ROOT} a=`, " ", "></svg>"),
  "spaces in a tag that never ends": fill(ROOT, " "),
  "one bare attribute, repeated": fill(ROOT, " a", "></svg>"),
  "<svg repeated, with no >": fill("", "<svg "),
  "elements that are never closed": fill(`${ROOT}>`, "<g>"),
};

// The validator lets these through although they are not XML, so only the time is checked.
const TIME_ONLY = {
  "spaces before a stray =": fill(ROOT, " ", "=></svg>"),
  "many different bare attributes": manyAttributes(),
};

for (const [name, source] of Object.entries({ ...WELL_FORMED, ...MALFORMED, ...TIME_ONLY })) {
  test(`a maximum-size SVG is validated quickly: ${name}`, () => {
    assert.ok(source.length <= MAX_SOURCE_BYTES && source.length > MAX_SOURCE_BYTES - 200,
      `the case must be as large as the tools accept, got ${source.length}`);
    const report = validateInChild(source);
    if (name in WELL_FORMED) assert.deepEqual(report, { valid: true, codes: [] });
    if (name in MALFORMED) assert.ok(report.codes.includes("malformed_xml"), report.codes.join(", "));
  });
}
