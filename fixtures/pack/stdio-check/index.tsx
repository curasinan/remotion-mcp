import { AbsoluteFill, Composition, registerRoot, useCurrentFrame } from "remotion";

/**
 * The entry point scripts/stdio-render-check.mjs renders. It is not part of the pack: src/index.ts never imports it.
 * Each frame has its own color, so a PNG shows which frame it holds.
 */
const Moving = () => <AbsoluteFill style={{ backgroundColor: `rgb(${useCurrentFrame() * 20}, 80, 160)` }} />;

registerRoot(() => (
  <Composition id="moving" component={Moving} width={160} height={90} fps={30} durationInFrames={10} />
));
