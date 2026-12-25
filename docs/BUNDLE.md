# Building and auditing the `.mcpb` bundle

The `.mcpb` is a zip: `manifest.json`, the compiled `dist/` under `server/`, the
runtime `node_modules`, and an icon. This document says what the bundle asks for
and how to check it, because a bundle user never runs `npm install` and so never
sees a lockfile or an advisory unless they go looking.

## What the bundle requests

The manifest declares its inputs in `user_config`, which the host maps to
environment variables at launch:

| Setting | Required | Default | Effect |
| --- | --- | --- | --- |
| Workspace directory | yes | **none** | `REMOTION_MCP_WORKSPACE`. Every file path resolves against it and cannot escape it. `viz_render_svg` can read image files anywhere beneath it, so it should be the narrowest folder that holds your work. |
| Chrome executable | no | auto-detect | `PUPPETEER_EXECUTABLE_PATH`. Only `viz_render_html` needs it, and only if auto-detection fails. |
| Allowed network hosts | no | empty (deny all) | `REMOTION_MCP_ALLOWED_HOSTS`. Comma-separated hostnames `viz_render_html` may load from. |

The workspace has **no default**. An earlier bundle defaulted it to `${HOME}`,
which combined with the SVG file-read finding meant the whole home tree was
reachable. The user now chooses the directory deliberately.

## Platform support

`compatibility.platforms` lists `darwin`, `win32` and `linux`, and the bundle carries
a prebuilt `@resvg/resvg-js` binary for each of six targets: win32 x64/arm64, darwin
x64/arm64, and **linux x64/arm64 glibc**.

**Linux means glibc.** There are no musl binaries, so the bundle will not load on
Alpine or another musl distribution — `@resvg/resvg-js` fails with "Failed to load
native binding", and none of this server's own diagnostics fire, because the failure
happens before its code runs. This is deliberate: a `.mcpb` runs inside a desktop
MCP host such as Claude Desktop, which is not distributed for musl, so the two
extra binaries would add ~4 MB compressed (~8 MB unpacked) for a platform that
cannot run the host application.

**The bundle's contents are pruned to that decision, because npm's alone are
host-dependent.** `npm ci` resolves resvg's platform packages from
`optionalDependencies` by the builder's os/cpu, and those packages declare no
`libc` field — so a glibc Linux builder installs `linux-x64-musl` next to
`linux-x64-gnu`, while a Windows builder installs neither. The shipped v1.2.1
carried a seventh, undecided binary exactly this way (~2 MB compressed that no
Windows-built bundle had), which is also why it passed its own size gate by only
32 KB: the baseline had been recorded from a Windows build. `build-bundle.mjs`
now deletes everything under `@resvg/` that is not in `NATIVE_TARGETS` after the
install — along with the `bare-*` packages, Bare-runtime implementations of
fs/path/url that nothing running under Node can load (they resolve only behind
the `"bare"` imports-map condition, and `bare-fs` is a hard dependency of
`tar-stream`, so no install flag removes them). Two tests in
`test/bundle.test.mjs` hold the line: *"the bundle ships exactly the intended
resvg packages"* asserts set equality in both directions, and *"no Bare-runtime
packages ship"* keeps the dead weight out.

To reverse the musl decision, uncomment the two musl entries in `NATIVE_TARGETS`
in `scripts/build-bundle.mjs` — the prune keeps whatever that list names. The
test *"the linux claim is either backed by musl binaries or documented as
glibc-only"* in `test/bundle.test.mjs` enforces that the claim is backed by the
**pair** or documented; one musl binary without its sibling is treated as a
build-host accident, not a decision.

### Which of those six are actually loaded before release

`test/bundle.test.mjs` asserts the six `.node` files are **present in the zip**.
Presence is not loadability: a truncated, wrong-architecture or otherwise unusable
binary passes that assertion and then fails on the user's machine with "Failed to
load native binding", thrown by the addon loader before this server's code runs.

That suite also *starts* the bundled server, so it does catch an unloadable binary —
for the single platform it happens to run on. The gap is the other five, and it was
measured rather than assumed. Rebuilding the `.mcpb` with one `.node` replaced by 27
bytes of text, leaving a structurally valid zip:

| Corrupted binary | `bundle.test.mjs` on Windows x64 |
| --- | --- |
| `win32-x64-msvc` (the host's own) | **9/10** — "the bundled server starts…" times out at `initialize` |
| `darwin-arm64` (any non-host) | **10/10 green**, artifact unusable for every macOS ARM user |

The `verify-bundle` job in `.github/workflows/ci.yml` closes that gap. It downloads
the built `.mcpb`, extracts it on a runner per platform, starts `server/index.js` out
of the extraction, and calls `viz_render_svg`. The static `import { Resvg }` in
`services/raster.ts` is what forces the addon to *load* — at startup, which is why a
bad binary shows up as a server that never answers `initialize`; the `viz_render_svg`
call is what forces it to *run* and emit bytes. `scripts/verify-bundle-runtime.mjs`
is that check; it runs on a checkout and a Node, with no `npm ci`, because the bundle
brings its own `node_modules`.

| Target | Loaded by | Runner |
| --- | --- | --- |
| `linux-x64-gnu` | `verify-bundle` | `ubuntu-latest` |
| `linux-arm64-gnu` | `verify-bundle` | `ubuntu-24.04-arm` |
| `win32-x64-msvc` | `verify-bundle` | `windows-latest` |
| `win32-arm64-msvc` | `verify-bundle` | `windows-11-arm` |
| `darwin-arm64` | `verify-bundle` | `macos-latest` |
| `darwin-x64` | `verify-bundle` | `macos-15-intel` |
| `linux-*-musl` | nothing — **not shipped**, see above | — |

Before that job existed, exactly one of the six was ever loaded: `linux-x64-gnu`, and
only incidentally, because the `bundle` job's `test:bundle` step happens to start the
bundled server on an x64 Ubuntu runner. The other five shipped having never been
executed anywhere. If a leg is dropped from that matrix, the binary it covered
returns to that state, and this table should say so.

Two limits on what a green `verify-bundle` means:

- **Linkage, not fidelity.** The verifier checks that a PNG came back and that its
  first eight bytes are the PNG signature. A binary that loads and rasterizes
  *incorrectly* passes every leg.
- **One runtime.** The job pins Node 24. A `.mcpb` runs under whatever Node the host
  application ships, and nothing verifies the artifact against that.

`macos-15-intel` is GitHub's last Intel macOS image, supported until August 2027.
When it goes, `darwin-x64` loses its runner — the binary can keep shipping, but the
row above has to change to say it is untested.

## Capabilities the running server exercises

The bundle grants a Node process, and that process:

- **spawns child processes** — the Remotion CLI, `npm`/`npx`, and a headless
  browser. Never through a shell: `spawn` is called with an explicit argv array
  and `shell:false`, and tool arguments are rejected before they can become CLI
  flags.
- **executes workspace code** — `remotion_list_compositions` and the render
  tools bundle and run the project's own TSX/JS. This is inherent to Remotion;
  it is why those tools are annotated `readOnlyHint:false, openWorldHint:true`.
- **starts a headless browser** — `viz_render_html`, sandbox on, with no network
  access unless a host is allowlisted. Loopback, private and link-local
  addresses stay blocked regardless.
- **writes files** — only under the workspace root, re-checked after directory
  creation.
- **reads image files** — `viz_render_svg` will decode an image referenced by a
  `data:` URI. It refuses any other reference, so it cannot read files off disk.

## Checking the dependencies without reinstalling

The bundle is a zip and carries a full lockfile, so "am I affected by advisory
X" is answerable without touching the install:

```bash
unzip -p remotion-viz-1.1.0.mcpb node_modules/.package-lock.json > pl.json
# then run npm audit against a directory holding pl.json as package-lock.json
npm audit --package-lock-only
```

On 2026-12-25 this lists nine packages, all rated high. Six are listed only because
they depend on one of these three, which have the advisories:

| Package | Comes with | Does the server reach it? |
| --- | --- | --- |
| `zod` 3 | direct dependency | **Yes**, with a small effect. [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5): it keeps one error per bad array element. `frames` of `remotion_render_still` is the only typed array a tool takes, and a million bad values cost about a second. |
| `extract-zip` | `puppeteer-core`, through `@puppeteer/browsers` | No. It unpacks a downloaded browser, and the server never downloads one that way. |
| `basic-ftp` | `puppeteer-core`, through `proxy-agent` | No. It is loaded only to fetch a proxy script over FTP. |

Each needs a major update: `zod` 4, or `puppeteer-core` 26, which needs a newer Node
than the 22.0 the manifest promises. CI fails only on a critical advisory
(`.github/workflows/ci.yml`), so check this table again when the audit's output changes.

Bundles up to v1.2.2 also carry `fast-xml-parser` 4, and there the server does reach the
advisory. [GHSA-7cfw-w2rf-f3jc](https://github.com/advisories/GHSA-7cfw-w2rf-f3jc): an SVG
with a very long run of spaces inside a tag hangs `viz_validate_svg` and `viz_render_svg`.
Later bundles carry version 5, which fixes it.

## Rebuilding

`npm run build` compiles `src/` to `dist/`. The bundle's `server/` must be
`dist/` from the same commit as its `manifest.json`; `verify-roundtrip.mjs`
checks a built tree against an installed one byte for byte.
