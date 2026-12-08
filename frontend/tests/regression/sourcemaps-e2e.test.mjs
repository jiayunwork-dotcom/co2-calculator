// End-to-end regression tests for the CO2 Calculator source-map workflow.
//
// These tests drive the REAL existing npm entries from the frontend package:
//   * `npm run build`  (quasar build + scripts/finalize-build.mjs)
//   * `GIT_SHA=... npm run sourcemaps:upload`
// and put a controllable `glitchtip-cli` test double on PATH. The double can
// pause before reading the uploaded directory (gate file), hash everything it
// reads, record argv, and fail on demand.
//
// Run from frontend/:
//   node --test tests/regression/sourcemaps-e2e.test.mjs
// (or `node --test tests/regression/` for both test files).
//
// The tests never talk to the network and never touch the real GlitchTip.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, before } from 'node:test';

import {
  TraceMap,
  eachMapping,
  originalPositionFor,
} from '@jridgewell/trace-mapping';
import { MAX_MAP_BYTES } from '../../scripts/sourcemaps-kit.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const DIST = path.join(ROOT, 'dist');
const SPA = path.join(DIST, 'spa');
const POINTER = path.join(DIST, 'current-release.json');
const STAGING_ROOT = path.join(DIST, '.upload-staging');

const BUILD_BUDGET_MS = 45_000;
const UPLOAD_VALIDATION_BUDGET_MS = 45_000;

// Start from a clean staging root so the final "no leftovers" assertion only
// accounts for this run's uploads.
before(() => {
  fs.rmSync(STAGING_ROOT, { recursive: true, force: true });
});

// Test double for the GlitchTip CLI. Contract exercised by the wrapper:
//   glitchtip-cli sourcemaps upload <dir> --release <sha> --org <o> --project <p>
// Env knobs:
//   FAKE_CLI_RECORD  JSONL file appended with lifecycle/events
//   FAKE_CLI_READY   file written once the process is about to wait on the gate
//   FAKE_CLI_GATE    if set, block until this file appears (then "read" files)
//   FAKE_CLI_FAIL    "1" -> exit 1 after recording the upload
const FAKE_CLI_SOURCE = [
  '#!/usr/bin/env node',
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import crypto from 'node:crypto';",
  '',
  'const recordPath = process.env.FAKE_CLI_RECORD;',
  'const readyPath = process.env.FAKE_CLI_READY;',
  'const gatePath = process.env.FAKE_CLI_GATE;',
  "const failMode = process.env.FAKE_CLI_FAIL === '1';",
  '',
  'function record(obj) {',
  '  if (recordPath) fs.appendFileSync(recordPath, JSON.stringify(Object.assign({ t: Date.now() }, obj)) + "\\n");',
  '}',
  '',
  'const argv = process.argv.slice(2);',
  "record({ event: 'start', argv, cwd: process.cwd(), pid: process.pid });",
  "if (argv[0] !== 'sourcemaps' || argv[1] !== 'upload') {",
  "  record({ event: 'error', reason: 'unexpected command', argv });",
  '  process.exit(2);',
  '}',
  'const dir = argv[2];',
  'const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };',
  "const release = opt('--release');",
  "const org = opt('--org');",
  "const project = opt('--project');",
  '',
  'if (readyPath) fs.writeFileSync(readyPath, String(process.pid));',
  'if (gatePath) {',
  '  const deadline = Date.now() + 90000;',
  '  const sab = new SharedArrayBuffer(4);',
  '  const view = new Int32Array(sab);',
  '  while (!fs.existsSync(gatePath)) {',
  '    if (Date.now() > deadline) { record({ event: "gate-timeout" }); process.exit(3); }',
  '    Atomics.wait(view, 0, 0, 50);',
  '  }',
  "  record({ event: 'resumed' });",
  '}',
  '',
  'const files = [];',
  'function walk(d) {',
  '  for (const e of fs.readdirSync(d, { withFileTypes: true })) {',
  '    const full = path.join(d, e.name);',
  '    if (e.isDirectory()) walk(full);',
  '    else if (e.isFile()) {',
  '      const buf = fs.readFileSync(full);',
  '      files.push({ rel: path.relative(dir, full).split(path.sep).join("/"), size: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") });',
  '    }',
  '  }',
  '}',
  'try { walk(dir); } catch (e) { record({ event: "read-error", error: e.message }); process.exit(4); }',
  'const maps = files.filter((f) => f.rel.endsWith(".map"));',
  "record({ event: 'uploaded', dir, release, org, project, mapCount: maps.length, maps, fileCount: files.length });",
  "if (failMode) { record({ event: 'fail-exit' }); process.exit(1); }",
  "record({ event: 'done' });",
  'process.exit(0);',
].join('\n');

function makeFakeCliBin() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-reg-fake-cli-'));
  const exe = path.join(bin, 'glitchtip-cli');
  fs.writeFileSync(exe, FAKE_CLI_SOURCE, { mode: 0o755 });
  fs.chmodSync(exe, 0o755);
  return bin;
}

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function testEnv(extra, fakeBin) {
  return {
    ...process.env,
    ...extra,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
  };
}

function runNpm(args, env, { timeoutMs = BUILD_BUDGET_MS + 30_000 } = {}) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const started = Date.now();
  const res = spawnSync(npm, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
  });
  return {
    status: res.status,
    signal: res.signal,
    durationMs: Date.now() - started,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function buildSha(sha) {
  return runNpm(
    ['run', 'build'],
    { ...process.env, GIT_SHA: sha },
    { timeoutMs: BUILD_BUDGET_MS + 30_000 },
  );
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readRecord(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

function hashTree(dir) {
  const map = new Map();
  for (const file of listFiles(dir)) {
    const rel = path.relative(dir, file).split(path.sep).join('/');
    map.set(
      rel,
      crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    );
  }
  return map;
}

async function waitForFile(file, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function startPausedUpload(
  sha,
  { fakeBin, record, ready, gate, fail = false },
) {
  const env = testEnv(
    {
      GIT_SHA: sha,
      GLITCHTIP_ORG: 'reg-org',
      GLITCHTIP_PROJECT: 'reg-project',
      FAKE_CLI_RECORD: record,
      ...(ready ? { FAKE_CLI_READY: ready } : {}),
      ...(gate ? { FAKE_CLI_GATE: gate } : {}),
      ...(fail ? { FAKE_CLI_FAIL: '1' } : {}),
    },
    fakeBin,
  );
  const child = spawn(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['run', 'sourcemaps:upload'],
    {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    exited,
    getOutput: () => output,
  };
}

function manifestFor(sha) {
  return readJson(path.join(DIST, 'sourcemaps', sha, 'manifest.json'));
}

// ---------------------------------------------------------------------------
// Phase 1: build hygiene + real source-map restoration
// ---------------------------------------------------------------------------

test('build publishes a map-free site and its maps restore the same-build Vue/TS sources', () => {
  const sha = 'reghyg01';
  const build = buildSha(sha);
  assert.equal(
    build.status,
    0,
    `build failed:\n${build.stdout}\n${build.stderr}`,
  );
  assert.ok(
    build.durationMs <= BUILD_BUDGET_MS,
    `build took ${build.durationMs}ms`,
  );

  // Homepage / styles / favicon are still published.
  const html = fs.readFileSync(path.join(SPA, 'index.html'), 'utf8');
  assert.match(html, /<title>EPFL CO2 Calculator<\/title>/);
  assert.ok(fs.existsSync(path.join(SPA, 'favicon.ico')));
  assert.ok(fs.existsSync(path.join(SPA, 'icons', 'favicon-32x32.png')));
  assert.ok(
    /assets\/index-[A-Za-z0-9_-]+\.css/.test(html),
    'index.html references the built CSS',
  );
  assert.ok(
    /assets\/index-[A-Za-z0-9_-]+\.js/.test(html),
    'index.html references the built JS entry',
  );

  // No map files or compressed map copies in the publish directory.
  const publishedFiles = listFiles(SPA);
  const mapLike = publishedFiles.filter(
    (f) => /\.map$/i.test(f) || /\.map\.(gz|gzip|br|zst|xz|bz2)$/i.test(f),
  );
  assert.deepEqual(
    mapLike,
    [],
    'dist/spa must not contain maps or compressed maps',
  );

  // No sourceMappingURL / inline map references and no embedded sourcesContent
  // in any browser-loaded asset.
  for (const file of publishedFiles) {
    const ext = path.extname(file).toLowerCase();
    if (!['.js', '.mjs', '.cjs', '.css', '.html', '.htm'].includes(ext))
      continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(
      !text.includes('sourceMappingURL'),
      `${path.relative(SPA, file)} still references a source map`,
    );
    assert.ok(
      !text.includes('sourcesContent'),
      `${path.relative(SPA, file)} embeds sourcesContent`,
    );
  }

  // Pointer + per-release manifest describe exactly this build.
  const pointer = readJson(POINTER);
  assert.equal(pointer.gitSha, sha);
  const manifest = manifestFor(sha);
  assert.equal(manifest.gitSha, sha);
  assert.ok(
    manifest.maps.length >= 50,
    `expected many maps, got ${manifest.maps.length}`,
  );
  for (const map of manifest.maps) {
    assert.ok(map.size <= MAX_MAP_BYTES, `map ${map.path} exceeds 32 MiB`);
    assert.ok(
      fs.existsSync(path.join(DIST, pointer.mapDir, map.path)),
      `map missing: ${map.path}`,
    );
    assert.ok(
      fs.existsSync(path.join(SPA, map.assetPath)),
      `published asset missing: ${map.assetPath}`,
    );
  }

  // The release baked into the bundle is the build-time GIT_SHA. The minifier
  // may emit the string with double quotes, single quotes, or backticks.
  const sentryMap = manifest.maps.find((m) =>
    /^assets\/sentry-.*\.js\.map$/.test(m.path),
  );
  assert.ok(sentryMap, 'expected the sentry/runtime chunk map');
  const sentryJs = fs.readFileSync(path.join(SPA, sentryMap.assetPath), 'utf8');
  const releaseForms = [
    `release:"${sha}"`,
    `release:'${sha}'`,
    'release:`' + sha + '`',
  ];
  assert.ok(
    releaseForms.some((form) => sentryJs.includes(form)),
    `bundle release tag must be GIT_SHA ${sha} (looked for ${releaseForms.join(' / ')})`,
  );

  // End-to-end symbolication check with a real source-map consumer: take a
  // generated position from the entry chunk map and resolve it to the exact
  // Vue source line shipped in this same build's sourcesContent.
  const entryMapEntry = manifest.maps.find((m) =>
    /^assets\/index-[A-Za-z0-9_-]+\.js\.map$/.test(m.path),
  );
  assert.ok(entryMapEntry, 'expected the entry index map');
  const mapJson = readJson(path.join(DIST, pointer.mapDir, entryMapEntry.path));
  const trace = new TraceMap(mapJson);
  let vueResolution = null;
  eachMapping(trace, (mapping) => {
    if (vueResolution || !mapping.source || !mapping.source.endsWith('.vue'))
      return;
    const resolved = originalPositionFor(trace, {
      line: mapping.generatedLine,
      column: mapping.generatedColumn,
    });
    if (!resolved.source) return;
    const sourceIndex = mapJson.sources.indexOf(mapping.source);
    const content = mapJson.sourcesContent?.[sourceIndex];
    if (!content) return;
    const repoRelative = mapping.source.split('/src/')[1];
    const repoFile = path.join(ROOT, 'src', repoRelative);
    if (
      fs.existsSync(repoFile) &&
      fs.readFileSync(repoFile, 'utf8') === content
    ) {
      vueResolution = { mapping, resolved, repoRelative, content };
    }
  });
  assert.ok(
    vueResolution,
    'entry map must resolve a generated position to a repo Vue source with matching content',
  );
  const { resolved, repoRelative, content } = vueResolution;
  assert.ok(
    resolved.source.endsWith(`src/${repoRelative}`) ||
      resolved.source.endsWith(repoRelative),
  );
  assert.ok(resolved.line >= 1 && resolved.line <= content.split('\n').length);
});

// ---------------------------------------------------------------------------
// Phase 2: reproducibility for the same GIT_SHA
// ---------------------------------------------------------------------------

test('two builds with the same GIT_SHA produce identical chunk names and bytes', async () => {
  const sha = 'regdet01';
  const first = buildSha(sha);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const manifest1 = manifestFor(sha);

  // Wait past millisecond timestamp granularity so a wall-clock regression
  // would definitely show up in the baked APP_BUILD_TIME.
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const second = buildSha(sha);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.ok(second.durationMs <= BUILD_BUDGET_MS);
  const manifest2 = manifestFor(sha);

  const pub1 = new Map(manifest1.published.map((f) => [f.path, f.sha256]));
  const pub2 = new Map(manifest2.published.map((f) => [f.path, f.sha256]));
  assert.equal(pub2.size, pub1.size);
  for (const [file, hash] of pub1) {
    assert.equal(
      pub2.get(file),
      hash,
      `published file changed across same-SHA rebuild: ${file}`,
    );
  }
  const maps1 = new Map(manifest1.maps.map((m) => [m.path, m.sha256]));
  const maps2 = new Map(manifest2.maps.map((m) => [m.path, m.sha256]));
  assert.equal(maps2.size, maps1.size);
  for (const [file, hash] of maps1) {
    assert.equal(
      maps2.get(file),
      hash,
      `map changed across same-SHA rebuild: ${file}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Phase 3: GIT_SHA gate + CLI argv contract + publish immutability
// ---------------------------------------------------------------------------

test('upload rejects a mismatched GIT_SHA without starting the CLI and matches argv contract', () => {
  const sha = 'regmism01';
  assert.equal(buildSha(sha).status, 0);
  const fakeBin = makeFakeCliBin();
  const tmp = makeTmpDir('co2-reg-mismatch-');
  const pointerSha = readJson(POINTER).gitSha;
  assert.equal(pointerSha, sha);

  // Wrong SHA: hard failure, no CLI invocation.
  const wrongRecord = path.join(tmp, 'wrong.jsonl');
  const before = hashTree(SPA);
  const wrong = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv(
      { GIT_SHA: 'reg-totally-different', FAKE_CLI_RECORD: wrongRecord },
      fakeBin,
    ),
  );
  assert.notEqual(wrong.status, 0, 'mismatched SHA must exit non-zero');
  assert.match(`${wrong.stdout}\n${wrong.stderr}`, /GIT_SHA mismatch/);
  assert.match(`${wrong.stdout}\n${wrong.stderr}`, new RegExp(sha));
  assert.ok(
    !fs.existsSync(wrongRecord),
    'glitchtip-cli must not be spawned on SHA mismatch',
  );
  assert.deepEqual(
    hashTree(SPA),
    before,
    'failed mismatch upload must not touch dist/spa',
  );

  // Matching SHA with the double: success and the historical argv shape.
  const okRecord = path.join(tmp, 'ok.jsonl');
  const ok = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv(
      {
        GIT_SHA: sha,
        GLITCHTIP_ORG: 'reg-org',
        GLITCHTIP_PROJECT: 'reg-project',
        FAKE_CLI_RECORD: okRecord,
      },
      fakeBin,
    ),
  );
  assert.equal(ok.status, 0, `upload failed:\n${ok.stdout}\n${ok.stderr}`);
  const events = readRecord(okRecord);
  const start = events.find((e) => e.event === 'start');
  const uploaded = events.find((e) => e.event === 'uploaded');
  assert.ok(start && uploaded);
  assert.deepEqual(start.argv.slice(0, 2), ['sourcemaps', 'upload']);
  assert.equal(start.argv[start.argv.indexOf('--release') + 1], sha);
  assert.equal(start.argv[start.argv.indexOf('--org') + 1], 'reg-org');
  assert.equal(start.argv[start.argv.indexOf('--project') + 1], 'reg-project');
  assert.equal(uploaded.release, sha);
  assert.equal(uploaded.org, 'reg-org');
  assert.equal(uploaded.project, 'reg-project');
  assert.ok(
    uploaded.dir.startsWith(STAGING_ROOT),
    'CLI must receive the private snapshot dir',
  );
  assert.ok(
    !fs.existsSync(uploaded.dir),
    'snapshot must be cleaned up after upload',
  );
  const manifest = manifestFor(sha);
  assert.equal(uploaded.mapCount, manifest.maps.length);
  assert.deepEqual(
    hashTree(SPA),
    before,
    'successful upload must not modify dist/spa bytes',
  );
});

// ---------------------------------------------------------------------------
// Phase 4: corrupt / oversize maps fail fast and are never sent
// ---------------------------------------------------------------------------

test('corrupt or >32 MiB maps error within 45s, are not uploaded, and leave dist/spa untouched', () => {
  const sha = 'regbad01';
  assert.equal(buildSha(sha).status, 0);
  const manifest = manifestFor(sha);
  const mapDir = path.join(DIST, manifest.mapDir);
  const fakeBin = makeFakeCliBin();
  const tmp = makeTmpDir('co2-reg-badmap-');
  const before = hashTree(SPA);

  // 4a. Oversize map (sparse 32 MiB + 1 byte) sorts early; size check wins.
  const huge = path.join(mapDir, 'assets', '000-oversize.js.map');
  const fd = fs.openSync(huge, 'w');
  fs.ftruncateSync(fd, MAX_MAP_BYTES + 1);
  fs.closeSync(fd);
  const hugeRecord = path.join(tmp, 'huge.jsonl');
  const tHuge = Date.now();
  const hugeResult = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv({ GIT_SHA: sha, FAKE_CLI_RECORD: hugeRecord }, fakeBin),
    { timeoutMs: UPLOAD_VALIDATION_BUDGET_MS },
  );
  const hugeMs = Date.now() - tHuge;
  assert.notEqual(hugeResult.status, 0);
  assert.ok(
    hugeMs < UPLOAD_VALIDATION_BUDGET_MS,
    `oversize failure took ${hugeMs}ms`,
  );
  assert.match(`${hugeResult.stdout}\n${hugeResult.stderr}`, /32 MiB/);
  assert.ok(!fs.existsSync(hugeRecord), 'oversize map must not reach the CLI');
  fs.rmSync(huge, { force: true });

  // 4b. Corrupt an existing map in place.
  const target = path.join(mapDir, manifest.maps[0].path);
  fs.appendFileSync(target, '\n this is definitely not valid json {{{');
  const badRecord = path.join(tmp, 'corrupt.jsonl');
  const tBad = Date.now();
  const badResult = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv({ GIT_SHA: sha, FAKE_CLI_RECORD: badRecord }, fakeBin),
    { timeoutMs: UPLOAD_VALIDATION_BUDGET_MS },
  );
  const badMs = Date.now() - tBad;
  assert.notEqual(badResult.status, 0);
  assert.ok(
    badMs < UPLOAD_VALIDATION_BUDGET_MS,
    `corrupt failure took ${badMs}ms`,
  );
  assert.match(
    `${badResult.stdout}\n${badResult.stderr}`,
    /corrupted|not a valid source map|not valid JSON/,
  );
  assert.ok(!fs.existsSync(badRecord), 'corrupt map must not reach the CLI');

  assert.deepEqual(
    hashTree(SPA),
    before,
    'validation failures must not modify dist/spa',
  );
  assert.equal(
    fs.readdirSync(STAGING_ROOT).length,
    0,
    'no staging snapshot may remain after failed validation',
  );
});

// ---------------------------------------------------------------------------
// Phase 5: paused upload snapshots the selected release; concurrent rebuild
// with another GIT_SHA cannot swap it; the next upload uses the new release;
// retries never mutate the publish directory.
// ---------------------------------------------------------------------------

test('paused upload keeps release A snapshot across a release-B rebuild; next upload uses B; retries are read-only', async () => {
  const shaA = 'regconcA';
  const shaB = 'regconcB';

  assert.equal(buildSha(shaA).status, 0);
  const manA = manifestFor(shaA);
  const fakeBin = makeFakeCliBin();
  const tmp = makeTmpDir('co2-reg-conc-');
  const recordA = path.join(tmp, 'recA.jsonl');
  const readyA = path.join(tmp, 'readyA');
  const gateA = path.join(tmp, 'gateA');

  // Start upload A; the double snapshots nothing itself - the wrapper has
  // already copied release A into a private staging dir before spawning it,
  // and the double blocks here before reading those files.
  const uploadA = startPausedUpload(shaA, {
    fakeBin,
    record: recordA,
    ready: readyA,
    gate: gateA,
  });
  await waitForFile(readyA);

  // While A's upload is paused, build a DIFFERENT GIT_SHA in the same workdir.
  const buildBStart = Date.now();
  const buildB = buildSha(shaB);
  assert.equal(
    buildB.status,
    0,
    `concurrent rebuild failed:\n${buildB.stdout}\n${buildB.stderr}`,
  );
  assert.ok(
    Date.now() - buildBStart <= BUILD_BUDGET_MS,
    'rebuild during paused upload exceeded 45s',
  );
  const manB = manifestFor(shaB);
  assert.equal(
    readJson(POINTER).gitSha,
    shaB,
    'the publish pointer now points at B',
  );

  // The two builds really did produce different chunk identities (the baked
  // GIT_SHA changes the runtime/sentry chunk hash).
  const sentryA = manA.maps.find((m) =>
    /^assets\/sentry-.*\.js\.map$/.test(m.path),
  );
  const sentryB = manB.maps.find((m) =>
    /^assets\/sentry-.*\.js\.map$/.test(m.path),
  );
  assert.ok(sentryA && sentryB);
  assert.notEqual(
    sentryA.path,
    sentryB.path,
    'expected distinct sentry chunk names for distinct SHAs',
  );

  // Resume the paused upload; it must finish successfully and send ONLY A.
  fs.writeFileSync(gateA, 'resume');
  const exitA = await Promise.race([
    uploadA.exited,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error('paused upload did not finish')),
        90_000,
      ),
    ),
  ]);
  assert.equal(
    exitA.code,
    0,
    `paused upload A failed:\n${uploadA.getOutput()}`,
  );

  const eventsA = readRecord(recordA);
  const uploadedA = eventsA.find((e) => e.event === 'uploaded');
  assert.ok(uploadedA, 'fake CLI must record the A upload');
  assert.equal(uploadedA.release, shaA);
  assert.equal(uploadedA.mapCount, manA.maps.length);
  const recordedA = new Map(uploadedA.maps.map((m) => [m.rel, m.sha256]));
  for (const map of manA.maps) {
    assert.equal(
      recordedA.get(map.path),
      map.sha256,
      `resumed upload must send release A bytes for ${map.path}`,
    );
  }
  // The A-specific chunk map (renamed by A's content hash) is what the paused
  // CLI read, proving it used the snapshot rather than the rebuilt B tree; the
  // B-specific map path does not exist in A's snapshot at all.
  assert.equal(recordedA.get(sentryA.path), sentryA.sha256);
  assert.ok(
    !recordedA.has(sentryB.path),
    'A snapshot must not contain release B maps',
  );
  assert.ok(!fs.existsSync(uploadedA.dir), 'A snapshot must be cleaned up');

  // The next upload invocation must select the newly published B.
  const recordB = path.join(tmp, 'recB.jsonl');
  const spaHashAfterB = hashTree(SPA);
  const uploadB = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv(
      {
        GIT_SHA: shaB,
        GLITCHTIP_ORG: 'reg-org',
        GLITCHTIP_PROJECT: 'reg-project',
        FAKE_CLI_RECORD: recordB,
      },
      fakeBin,
    ),
  );
  assert.equal(
    uploadB.status,
    0,
    `upload B failed:\n${uploadB.stdout}\n${uploadB.stderr}`,
  );
  const uploadedB = readRecord(recordB).find((e) => e.event === 'uploaded');
  assert.equal(uploadedB.release, shaB);
  const recordedB = new Map(uploadedB.maps.map((m) => [m.rel, m.sha256]));
  for (const map of manB.maps) {
    assert.equal(
      recordedB.get(map.path),
      map.sha256,
      `next upload must use release B map ${map.path}`,
    );
  }
  assert.equal(recordedB.get(sentryB.path), sentryB.sha256);

  // A failing retry then a successful retry must not alter dist/spa bytes.
  const recordFail = path.join(tmp, 'recFail.jsonl');
  const retryFail = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv(
      { GIT_SHA: shaB, FAKE_CLI_RECORD: recordFail, FAKE_CLI_FAIL: '1' },
      fakeBin,
    ),
  );
  assert.notEqual(retryFail.status, 0, 'fake CLI failure must propagate');
  assert.deepEqual(
    hashTree(SPA),
    spaHashAfterB,
    'failed retry must not change publish bytes',
  );

  const recordRetry = path.join(tmp, 'recRetry.jsonl');
  const retryOk = runNpm(
    ['run', 'sourcemaps:upload'],
    testEnv({ GIT_SHA: shaB, FAKE_CLI_RECORD: recordRetry }, fakeBin),
  );
  assert.equal(
    retryOk.status,
    0,
    `retry upload failed:\n${retryOk.stdout}\n${retryOk.stderr}`,
  );
  assert.deepEqual(
    hashTree(SPA),
    spaHashAfterB,
    'successful retry must not change publish bytes',
  );
  assert.equal(
    fs.readdirSync(STAGING_ROOT).length,
    0,
    'all staging snapshots must be removed',
  );
});
