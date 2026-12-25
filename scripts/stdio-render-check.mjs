// Drives the stdio server's render tools against the real Remotion CLI in fixtures/pack, and compares what each tool
// reports with the file on disk. The test suite uses a stub CLI, which only knows the rules someone wrote into it.
// Needs `npm ci --prefix fixtures/pack`. Usage: node scripts/stdio-render-check.mjs [server's index.js]
// Without an argument it runs dist/index.js, so `npm run build` first.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PNG } from "pngjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = path.join(REPO, "fixtures", "pack");
const SERVER = path.resolve(process.argv[2] ?? path.join(REPO, "dist", "index.js"));
/** For one call. The first one may also download Chrome. */
const CALL_TIMEOUT_MS = 240_000;

const out = fs.mkdtempSync(path.join(PROJECT, "tmp-stdio-check-"));
/** Keeps these calls out of the user's own audit log and Studio registry. */
const state = fs.mkdtempSync(path.join(os.tmpdir(), "stdio-render-check-"));
const relative = (name) => path.relative(REPO, path.join(out, name)).split(path.sep).join("/");
const client = new Client({ name: "stdio-render-check", version: "1.0.0" });

const call = (name, args, output) => client.callTool({
  name,
  arguments: {
    project_dir: "fixtures/pack", entry_point: "stdio-check/index.tsx", composition_id: "moving",
    output_path: relative(output), ...args,
  },
}, undefined, { timeout: CALL_TIMEOUT_MS });

/** The file a successful call wrote, after checking that the tool reported that path and its real size. */
async function written(name, args, output) {
  const result = await call(name, args, output);
  assert.ok(!result.isError, result.content?.[0]?.text);
  const bytes = fs.readFileSync(path.join(out, output));
  assert.equal(result.structuredContent.output_path, path.relative(REPO, path.join(out, output)));
  assert.equal(result.structuredContent.file_size_bytes, bytes.length);
  assert.ok(bytes.length > 0, "the file is empty");
  return { bytes, data: result.structuredContent };
}

/** Which frame of the composition the pixel at (x, y) shows. */
function frameAt(png, x, y) {
  const at = (y * png.width + x) * 4;
  const [r, g, b] = png.data.subarray(at, at + 3);
  assert.ok(Math.abs(g - 80) <= 3 && Math.abs(b - 160) <= 3, `not the composition's color: ${r}, ${g}, ${b}`);
  return Math.round(r / 20);
}

/** The number of images in a GIF. */
function gifFrames(gif) {
  const tableSize = (flags) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  let at = 13 + tableSize(gif[10]);
  let images = 0;
  while (gif[at] !== 0x3b) {
    if (gif[at] === 0x2c) {
      images += 1;
      at += 11 + tableSize(gif[at + 9]);
    } else {
      assert.equal(gif[at], 0x21, `not a GIF block at byte ${at}`);
      at += 2;
    }
    while (gif[at] !== 0) at += gif[at] + 1;
    at += 1;
  }
  return images;
}

/** The number of samples in an mp4's only track: the count in its `stsz` box. */
function mp4Frames(mp4) {
  const at = mp4.indexOf("stsz", 0, "latin1");
  assert.ok(at > 0 && mp4.indexOf("stsz", at + 4, "latin1") === -1, "expected exactly one track");
  return mp4.readUInt32BE(at + 12);
}

const CASES = {
  "a still shows the frame asked for": async () => {
    const { bytes } = await written("remotion_render_still", { frame: 4, return_image: false }, "still.png");
    const png = PNG.sync.read(bytes);
    assert.deepEqual([png.width, png.height, frameAt(png, 80, 45)], [160, 90, 4]);
  },
  "a strip tiles the frames asked for, in order": async () => {
    const { bytes, data } = await written("remotion_render_still", { frames: [0, 3, 9], return_image: false }, "strip.png");
    assert.deepEqual(data.frames_rendered, [0, 3, 9]);
    const png = PNG.sync.read(bytes);
    assert.deepEqual([80, 240, 400].map((x) => frameAt(png, x, 45)), [0, 3, 9]);
    const left = fs.readdirSync(PROJECT).filter((name) => name.startsWith("remotion-strip-"));
    assert.deepEqual(left, [], "the frame directory was left behind");
  },
  "one frame is a one-frame mp4": async () => {
    const { bytes } = await written("remotion_render_video", { frames: "3" }, "one.mp4");
    assert.equal(bytes.toString("latin1", 4, 8), "ftyp");
    assert.equal(mp4Frames(bytes), 1);
  },
  "a three-frame range is a three-frame gif": async () => {
    const { bytes } = await written("remotion_render_video", { frames: "0-2", codec: "gif" }, "range.gif");
    assert.equal(bytes.toString("latin1", 0, 4), "GIF8");
    assert.equal(gifFrames(bytes), 3);
  },
  "a video path without an extension is refused, and nothing is written": async () => {
    const before = fs.readdirSync(out);
    const result = await call("remotion_render_video", { frames: "0-2" }, "clip");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /has no file extension/);
    assert.deepEqual(fs.readdirSync(out), before);
  },
};

let failed = 0;
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: {
      ...process.env, REMOTION_MCP_WORKSPACE: REPO, REMOTION_MCP_STATE_DIR: state,
      REMOTION_MCP_AUDIT_LOG: path.join(state, "audit.jsonl"),
    },
    stderr: "ignore",
  }));
  for (const [label, run] of Object.entries(CASES)) {
    const started = performance.now();
    try {
      await run();
      console.log(`stdio-render-check: PASS ${label} (${Math.round(performance.now() - started)} ms)`);
    } catch (error) {
      failed += 1;
      console.error(`stdio-render-check: FAIL ${label}\n${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  await client.close();
  for (const dir of [out, state]) fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failed === 0 ? "stdio-render-check: every case passed" : `stdio-render-check: ${failed} case(s) failed`);
process.exitCode = failed === 0 ? 0 : 1;
