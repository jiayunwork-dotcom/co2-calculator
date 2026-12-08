# EPFL CO₂ Calculator (co2-calculator)

co2-calculator

## Install the dependencies

```bash
npm ci
# or
npm install
```

### Start the app in development mode (hot-code reloading, error reporting, etc.)

```bash
npm run dev
# equivalent to: quasar dev
```

### Lint the files

```bash
npm run lint
# or
npm run format
```

### Build the app for production

```bash
npm run build
```

This runs `quasar build` followed by `node scripts/finalize-build.mjs` and,
using the repository's homepage and static assets, finishes in well under
45 s on a normal machine.

## Production output and source maps (GlitchTip)

The site served by nginx (and by `npm run preview` / the Playwright
homepage tests) is `dist/spa`. The build keeps that directory
**publish-safe**:

- `dist/spa` contains the HTML/CSS/JS site plus `public/` assets (homepage,
  styles, favicon, fonts, …).
- It contains **no `.map` files and no compressed map copies**
  (`.map.gz`, `.map.br`, …).
- The browser-loaded JS, CSS and HTML contain **no inline source maps
  (`sourcesContent`) and no `sourceMappingURL`** references. Quasar rewrites
  `build.sourcemap: true` into Vite's `'inline'` mode, so
  `quasar.config.js` sets `sourcemap: 'hidden'`: real external maps are
  emitted without a reference comment. The finalize step then relocates the
  maps and strips any leftover reference as a safety net.

The maps for the exact build are kept **outside** the published tree:

```
dist/
  spa/                         # the site (copied into the nginx image)
  current-release.json         # pointer to the build's release + map dir
  sourcemaps/<GIT_SHA>/
    manifest.json              # per-file sha256/size for the publish + maps
    assets/*.js.map            # external maps (with sourcesContent)
    assets/*.css.map
  .upload-staging/             # temporary per-upload snapshots (auto-removed)
```

`GIT_SHA` is the release tag baked into the bundle (`APP_VERSION`, used by
`src/boot/sentry.ts` as the Sentry/GlitchTip `release`). Resolution order is
the `GIT_SHA` environment variable, then `git rev-parse --short HEAD`, then
`dev`. The build timestamp (`APP_BUILD_TIME`) is deterministic
(`SOURCE_DATE_EPOCH`, the checked-out commit date, or the SHA), so two
builds with the same `GIT_SHA` produce identical chunk names and bytes.

### Uploading the maps after a build

After `npm run build`, upload that build's maps with the existing command:

```bash
GIT_SHA=<the same SHA used for the build> \
GLITCHTIP_ORG=<your-glitchtip-org> \
GLITCHTIP_PROJECT=<your-glitchtip-project> \
npm run sourcemaps:upload
```

The command is implemented by `scripts/sourcemaps-upload.mjs` and invokes
`glitchtip-cli sourcemaps upload` (the official binary from
<https://gitlab.com/glitchtip/glitchtip-cli/-/releases> must be on `PATH`;
the CLI also reads `SENTRY_URL` / `SENTRY_AUTH_TOKEN` / `SENTRY_ORG` /
`SENTRY_PROJECT` or its config file for server URL and token).

The wrapper enforces the release-to-build identity and protects the publish
directory:

1. The `GIT_SHA` passed to the upload must equal the version recorded by the
   latest build in `dist/current-release.json`. On mismatch the command
   exits non-zero (code `2`) and **never starts `glitchtip-cli`**.
2. Every map is validated before anything is sent: it must parse as a v3
   source map and be no larger than **32 MiB**. A corrupt or oversized map
   makes the command fail within seconds (well inside 45 s); the bad map is
   not uploaded.
3. The selected `dist/spa` plus its maps are copied into a private snapshot
   under `dist/.upload-staging/`, and the CLI uploads that snapshot. If an
   upload is paused while the CLI reads files and another
   `GIT_SHA` build runs in the same working directory, the resumed upload
   still sends only the originally selected release; the next upload picks
   up the new `dist/current-release.json`.
4. Uploads and retries only **read** `dist/spa` and the map store. They never
   modify bytes in the publish directory, and each snapshot is removed when
   the CLI exits (including on CLI failure).

Because the uploaded maps are the ones produced by the same build (same
content-hashed chunk names and embedded `sourcesContent` for the Vue/TS
sources), GlitchTip restores published JS line/column positions to the
matching `.vue` / `.ts` files and lines of that build. Maps from a different
build under the same release number are never selected: the upload is gated
by the build pointer and snapshots the exact selected release.

The nginx config additionally returns `404` for `*.map` (and compressed map
copies) as defense in depth; with the pipeline above no map files are
shipped in the image at all.

### Regression tests for the source-map pipeline

Zero-network Node test runner suites live in `tests/regression/` and use a
controllable fake `glitchtip-cli` (PATH double with a pause gate). They
cover publish-tree hygiene, same-`GIT_SHA` determinism, the SHA mismatch
gate, corrupt/oversize map failures (including the 45 s bound), the paused
upload / concurrent rebuild snapshot isolation, next-upload selection, and
read-only retries:

Run with the built-in Node test runner (the glob works on Node 22 and 24;
pass the two files explicitly on shells without glob expansion):

```bash
node --test tests/regression/*.test.mjs
# or only the end-to-end suite:
node --test tests/regression/sourcemaps-e2e.test.mjs
```

These tests run real `npm run build` invocations (a few builds, ~1–2 min
total) and create their fake CLI and gate files under the OS temp directory.

### Existing test commands

```bash
npm run test-ct      # Playwright component tests (tests/unit)
npm run test:e2e     # Playwright integration tests (tests/integration),
                     # including tests/integration/home.spec.ts, which starts
                     # `npm run preview` against dist/spa on port 4173
npm test             # test-ct then test:e2e
```

The homepage test (`tests/integration/home.spec.ts`) only needs a successful
`npm run build` first; `npm run dev` is unaffected by the source-map changes
(dev server serves its own source maps).

### Customize the configuration

See [Configuring quasar.config.js](https://v2.quasar.dev/quasar-cli-vite/quasar-config-js).
The source-map pipeline helpers live in `scripts/sourcemaps-kit.mjs`
(shared by `scripts/finalize-build.mjs` and
`scripts/sourcemaps-upload.mjs`).
