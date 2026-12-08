#!/usr/bin/env node
// Post-build finalize step invoked by the existing `npm run build` script
// (`quasar build && node scripts/finalize-build.mjs`). It keeps dist/spa a
// map-free, reference-free publish directory and stages the matching source
// maps for `npm run sourcemaps:upload`. See sourcemaps-kit.mjs for the full
// workflow contract.
import { finalizeBuild } from './sourcemaps-kit.mjs';

try {
  finalizeBuild();
} catch (err) {
  console.error(`[finalize-build] ${err.message}`);
  process.exit(err.exitCode ?? 1);
}
