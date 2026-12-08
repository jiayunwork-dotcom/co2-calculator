// Shared logic for the CO2 Calculator production source-map workflow.
//
// The build (`npm run build` -> `quasar build && node scripts/finalize-build.mjs`)
// is responsible for:
//   1. emitting real external source maps (quasar.config.js uses
//      `sourcemap: 'hidden'` because Quasar rewrites `sourcemap: true` into
//      *inline* maps with embedded sourcesContent — see
//      @quasar/app-vite/lib/config-tools.js),
//   2. moving every `*.map` out of `dist/spa` into the per-release store
//      `dist/sourcemaps/<GIT_SHA>/` and deleting compressed map copies,
//   3. stripping any leftover `sourceMappingURL` reference from the
//      browser-loaded JS/CSS/HTML,
//   4. writing `dist/current-release.json` (the version pointer the upload
//      command checks) plus a content manifest.
//
// `npm run sourcemaps:upload` (`scripts/sourcemaps-upload.mjs`) then:
//   1. resolves the requested GIT_SHA exactly like the build does
//      (GIT_SHA env first, then `git rev-parse --short HEAD`),
//   2. refuses to run when that SHA does not match the publish directory's
//      recorded version (and never spawns glitchtip-cli in that case),
//   3. validates every map that would be uploaded (parseable JSON, <= 32 MiB)
//      BEFORE spawning the CLI,
//   4. copies the selected publish + maps into a private snapshot directory
//      and points `glitchtip-cli sourcemaps upload` at that snapshot. The
//      snapshot is what an in-flight (paused) upload reads, so a rebuild with
//      another GIT_SHA in the same working directory cannot swap its files.
//
// Nothing in this module ever writes under `dist/spa` from the upload path:
// uploads and retries only read the publish directory and the map store and
// write to `dist/.upload-staging/` (removed when the CLI exits).

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FRONTEND_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

export const DIST_DIR = path.join(FRONTEND_ROOT, 'dist');
export const SPA_DIR = path.join(DIST_DIR, 'spa');
export const MAP_STORE_DIR = path.join(DIST_DIR, 'sourcemaps');
export const RELEASE_POINTER = path.join(DIST_DIR, 'current-release.json');
export const UPLOAD_STAGING_ROOT = path.join(DIST_DIR, '.upload-staging');

// GlitchTip rejects source maps larger than this; the upload wrapper enforces
// the same limit locally so a bad/oversize map fails fast (well under 45s)
// and is never sent. "Greater than 32 MiB" is rejected; exactly 32 MiB is OK.
export const MAX_MAP_BYTES = 32 * 1024 * 1024;

const MAP_FILE_RE = /\.map$/i;
const COMPRESSED_MAP_RE = /\.map\.(?:gz|gzip|br|zst|xz|bz2)$/i;
const ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.htm',
]);

export class SourceMapWorkflowError extends Error {
  constructor(message, { code = 'SOURCE_MAP_ERROR', exitCode = 1 } = {}) {
    super(message);
    this.name = 'SourceMapWorkflowError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/**
 * Resolve the release identity used by both the build and the upload command.
 * Mirrors the resolution in quasar.config.js: explicit GIT_SHA env wins
 * (Docker/CI pass the full GitHub SHA), otherwise the short HEAD SHA of the
 * enclosing git worktree, otherwise null (callers fall back to "dev").
 */
export function resolveGitSha({ env = process.env, cwd = FRONTEND_ROOT } = {}) {
  const fromEnv = typeof env.GIT_SHA === 'string' ? env.GIT_SHA.trim() : '';
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

/** Deterministic build timestamp: never a wall-clock value (which would make
 *  same-SHA rebuilds produce different bundle bytes and chunk names). */
export function resolveBuildTime({
  env = process.env,
  cwd = FRONTEND_ROOT,
  gitSha,
} = {}) {
  const epoch = env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && epoch !== '') {
    // SOURCE_DATE_EPOCH is conventionally seconds since the Unix epoch.
    const d = new Date(Number(epoch) * 1000);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  try {
    const iso = execFileSync('git', ['show', '-s', '--format=%cI', 'HEAD'], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  } catch {
    // no git metadata (e.g. a Docker build context without .git)
  }
  // Last resort: pin to the release identity so identical GIT_SHA builds stay
  // byte-identical. The value is not rendered in the UI.
  return gitSha && gitSha !== 'dev' ? gitSha : 'unknown';
}

export function listFilesRecursive(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

export function sha256File(file) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Remove sourceMappingURL references from browser-loaded text assets.
 * With `sourcemap: 'hidden'` Vite never emits the comment, so this is a
 * defensive safety net (and keeps the published tree clean if the config is
 * ever changed back). It only removes the trailing reference comment; code
 * line/columns are untouched.
 */
export function stripSourceMappingUrls(content, ext) {
  const e = ext.toLowerCase();
  if (e === '.css') {
    return content.replace(
      /\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\/[ \t]?/g,
      '',
    );
  }
  if (e === '.html' || e === '.htm') {
    return content
      .replace(/<!--[\s\S]*?sourceMappingURL[\s\S]*?-->/g, '')
      .replace(/[ \t]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, '');
  }
  // JS / MJS / CJS line comments: `//# sourceMappingURL=...`, `//@ ...`,
  // including `data:application/json;base64,...` inline maps.
  return content.replace(/[ \t]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, '');
}

function copyDirectoryRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirectoryRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
    // symlinks are not expected in dist; ignore them.
  }
}

/**
 * Post-build step. Relocates maps out of the publish tree, sanitizes asset
 * comments, and records the release pointer + manifest. Idempotent for a fresh
 * build (Quasar removes dist/spa before every build; the per-SHA map store is
 * overwritten in place).
 */
export function finalizeBuild(options = {}) {
  const log = options.log ?? console.log;
  const sha = (options.sha && options.sha.trim()) || resolveGitSha() || 'dev';

  if (!fs.existsSync(path.join(SPA_DIR, 'index.html'))) {
    throw new SourceMapWorkflowError(
      `${SPA_DIR}/index.html is missing; run \`npm run build\` before finalizing source maps.`,
      { code: 'NO_BUILD_OUTPUT', exitCode: 1 },
    );
  }

  const releaseMapDir = path.join(MAP_STORE_DIR, sha);
  fs.mkdirSync(releaseMapDir, { recursive: true });

  // 1) Move standalone maps out of dist/spa; remove compressed map copies.
  const mapEntries = [];
  const removedCompressedMaps = [];
  for (const file of listFilesRecursive(SPA_DIR)) {
    const rel = path.relative(SPA_DIR, file).split(path.sep).join('/');
    if (MAP_FILE_RE.test(file)) {
      const dest = path.join(releaseMapDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(file, dest);
      mapEntries.push({ rel, abs: dest });
    } else if (COMPRESSED_MAP_RE.test(file)) {
      fs.rmSync(file, { force: true });
      removedCompressedMaps.push(rel);
    }
  }

  // 2) Strip any sourceMappingURL / inline-map references from shipped assets.
  const sanitizedAssets = [];
  for (const file of listFilesRecursive(SPA_DIR)) {
    const ext = path.extname(file);
    if (!ASSET_EXTENSIONS.has(ext.toLowerCase())) continue;
    const before = fs.readFileSync(file, 'utf8');
    const after = stripSourceMappingUrls(before, ext);
    if (after !== before) {
      fs.writeFileSync(file, after);
      sanitizedAssets.push(
        path.relative(SPA_DIR, file).split(path.sep).join('/'),
      );
    }
  }

  // 3) Hash the exact published bytes (post-sanitization).
  const published = listFilesRecursive(SPA_DIR).map((file) => {
    const rel = path.relative(SPA_DIR, file).split(path.sep).join('/');
    const stat = fs.statSync(file);
    return { path: rel, size: stat.size, sha256: sha256File(file) };
  });
  published.sort((a, b) => a.path.localeCompare(b.path));

  // 4) Describe the relocated maps. Validate JSON shape here too so a broken
  //    build output is reported at build time rather than at upload time.
  const maps = mapEntries.map(({ rel, abs }) => {
    const buf = fs.readFileSync(abs);
    const entry = {
      path: rel,
      assetPath: rel.replace(MAP_FILE_RE, ''),
      size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
    try {
      const map = JSON.parse(buf.toString('utf8'));
      entry.mapFile = typeof map.file === 'string' ? map.file : null;
      entry.sourcesCount = Array.isArray(map.sources) ? map.sources.length : 0;
    } catch (err) {
      throw new SourceMapWorkflowError(
        `Relocated map ${rel} is not valid JSON: ${err.message}`,
        { code: 'MAP_CORRUPT', exitCode: 1 },
      );
    }
    return entry;
  });
  maps.sort((a, b) => a.path.localeCompare(b.path));

  const mapDirRel = path
    .relative(DIST_DIR, releaseMapDir)
    .split(path.sep)
    .join('/');
  const manifest = {
    schemaVersion: 1,
    gitSha: sha,
    spaDir: 'spa',
    mapDir: mapDirRel,
    // No timestamp/random field: same-SHA rebuilds must yield identical bytes.
    maps,
    published,
  };
  const manifestRel = path.join(mapDirRel, 'manifest.json');
  writeJsonAtomic(path.join(DIST_DIR, manifestRel), manifest);

  const pointer = {
    schemaVersion: 1,
    gitSha: sha,
    spaDir: 'spa',
    mapDir: mapDirRel,
    manifest: manifestRel,
  };
  writeJsonAtomic(RELEASE_POINTER, pointer);

  log(
    `[sourcemaps] release ${sha}: ${maps.length} map(s) stored in ${path.relative(FRONTEND_ROOT, releaseMapDir)}` +
      (removedCompressedMaps.length
        ? `; removed ${removedCompressedMaps.length} compressed map copy/copies`
        : '') +
      (sanitizedAssets.length
        ? `; stripped sourceMappingURL from ${sanitizedAssets.length} asset(s)`
        : '') +
      `; dist/spa contains no map files.`,
  );

  return {
    sha,
    releaseMapDir,
    manifest,
    pointer,
    removedCompressedMaps,
    sanitizedAssets,
  };
}

export function readReleasePointer() {
  if (!fs.existsSync(RELEASE_POINTER)) return null;
  return JSON.parse(fs.readFileSync(RELEASE_POINTER, 'utf8'));
}

/** Validate one map file for upload: size cap first (cheap, fails on sparse
 *  over-size files without reading them), then JSON + shape. */
export function validateMapFile(abs, { maxBytes = MAX_MAP_BYTES } = {}) {
  const rel = path.relative(MAP_STORE_DIR, abs).split(path.sep).join('/');
  const stat = fs.statSync(abs);
  if (!stat.isFile()) {
    throw new SourceMapWorkflowError(`Map path is not a file: ${rel}`, {
      code: 'MAP_INVALID',
      exitCode: 3,
    });
  }
  if (stat.size > maxBytes) {
    throw new SourceMapWorkflowError(
      `Source map ${rel} is ${stat.size} bytes (${(stat.size / 1024 / 1024).toFixed(2)} MiB), ` +
        `which exceeds the 32 MiB (${maxBytes} bytes) upload limit; refusing to upload.`,
      { code: 'MAP_TOO_LARGE', exitCode: 3 },
    );
  }
  const text = fs.readFileSync(abs, 'utf8');
  let map;
  try {
    map = JSON.parse(text);
  } catch (err) {
    throw new SourceMapWorkflowError(
      `Source map ${rel} is corrupted and is not valid JSON (${err.message}); refusing to upload.`,
      { code: 'MAP_CORRUPT', exitCode: 3 },
    );
  }
  if (
    !map ||
    typeof map !== 'object' ||
    !Array.isArray(map.sources) ||
    typeof map.mappings !== 'string'
  ) {
    throw new SourceMapWorkflowError(
      `Source map ${rel} is not a valid source map (expected version 3 shape with "sources" and "mappings"); refusing to upload.`,
      { code: 'MAP_CORRUPT', exitCode: 3 },
    );
  }
  return { size: stat.size, map };
}

/**
 * Verify the requested SHA matches the publish directory's recorded version,
 * validate every selected map, and build an isolated snapshot of exactly that
 * release (published site + its maps side by side). The returned staging dir
 * is the only path passed to glitchtip-cli, so a concurrent rebuild cannot
 * change what the upload reads.
 */
export function prepareUpload({ requestedSha, log = console.log } = {}) {
  const pointer = readReleasePointer();
  if (!pointer) {
    throw new SourceMapWorkflowError(
      `No build metadata found at ${path.relative(FRONTEND_ROOT, RELEASE_POINTER)}. ` +
        `Run \`GIT_SHA=<sha> npm run build\` first (the build writes the release pointer).`,
      { code: 'NO_BUILD_METADATA', exitCode: 4 },
    );
  }
  if (!requestedSha) {
    throw new SourceMapWorkflowError(
      'GIT_SHA is not set and `git rev-parse --short HEAD` failed; specify the release with `GIT_SHA=<sha> npm run sourcemaps:upload`.',
      { code: 'NO_GIT_SHA', exitCode: 4 },
    );
  }
  if (pointer.gitSha !== requestedSha) {
    throw new SourceMapWorkflowError(
      `GIT_SHA mismatch: upload requested "${requestedSha}" but the current dist/spa was built and recorded as "${pointer.gitSha}". ` +
        `Rebuild with GIT_SHA=${requestedSha} or upload the matching release (GIT_SHA=${pointer.gitSha}). No upload was started.`,
      { code: 'GIT_SHA_MISMATCH', exitCode: 2 },
    );
  }

  const mapDirAbs = path.join(DIST_DIR, pointer.mapDir);
  if (!fs.existsSync(mapDirAbs) || !fs.statSync(mapDirAbs).isDirectory()) {
    throw new SourceMapWorkflowError(
      `Recorded map directory is missing: ${path.relative(FRONTEND_ROOT, mapDirAbs)}`,
      { code: 'MAP_STORE_MISSING', exitCode: 4 },
    );
  }

  const mapFiles = listFilesRecursive(mapDirAbs).filter(
    (f) => MAP_FILE_RE.test(f) && !COMPRESSED_MAP_RE.test(f),
  );
  if (mapFiles.length === 0) {
    throw new SourceMapWorkflowError(
      `No .map files found in ${path.relative(FRONTEND_ROOT, mapDirAbs)}; did the build emit source maps?`,
      { code: 'NO_MAPS', exitCode: 4 },
    );
  }

  // Validate everything before creating the snapshot or spawning the CLI:
  // a bad/oversize map must fail fast and nothing must be sent.
  const maps = mapFiles.map((abs) => {
    const rel = path.relative(mapDirAbs, abs).split(path.sep).join('/');
    const validated = validateMapFile(abs);
    return { abs, rel, ...validated };
  });

  const safeSha = requestedSha.replace(/[^A-Za-z0-9._-]+/g, '_');
  const stagingDir = path.join(
    UPLOAD_STAGING_ROOT,
    `${safeSha}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    // Exact bytes of the selected publish...
    copyDirectoryRecursive(SPA_DIR, stagingDir);
    // ...plus the matching maps at the same relative locations they occupied
    // before relocation (e.g. <staging>/assets/index-HASH.js.map next to
    // <staging>/assets/index-HASH.js), reproducing the layout the CLI expects.
    for (const map of maps) {
      const dest = path.join(stagingDir, map.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(map.abs, dest);
    }
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw new SourceMapWorkflowError(
      `Failed to snapshot release ${requestedSha}: ${err.message}`,
      {
        code: 'SNAPSHOT_FAILED',
        exitCode: 1,
      },
    );
  }

  log(
    `[sourcemaps] Selected release ${requestedSha}: ${maps.length} map(s), snapshot at ${path.relative(FRONTEND_ROOT, stagingDir)}`,
  );
  return { pointer, stagingDir, maps, release: requestedSha };
}

export function removeStaging(stagingDir) {
  if (stagingDir && stagingDir.startsWith(UPLOAD_STAGING_ROOT)) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
