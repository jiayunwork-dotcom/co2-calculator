// Unit tests for scripts/sourcemaps-kit.mjs pure logic and validation rules.
// Run with: node --test tests/regression/sourcemap-kit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  MAX_MAP_BYTES,
  stripSourceMappingUrls,
  validateMapFile,
  resolveGitSha,
} from '../../scripts/sourcemaps-kit.mjs';

test('stripSourceMappingUrls removes JS line comments including inline data maps', () => {
  const code =
    'const a=1;const b=2;\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n';
  const out = stripSourceMappingUrls(code, '.js');
  assert.ok(!out.includes('sourceMappingURL'));
  assert.ok(out.includes('const a=1;const b=2;'));
  // Code line positions are preserved (the comment was a trailing line).
  assert.equal(out.split('\n')[0], 'const a=1;const b=2;');

  const legacy = 'var x=1;//@ sourceMappingURL=old.js.map';
  assert.ok(
    !stripSourceMappingUrls(legacy, '.mjs').includes('sourceMappingURL'),
  );
  assert.ok(stripSourceMappingUrls(legacy, '.mjs').startsWith('var x=1;'));
});

test('stripSourceMappingUrls removes CSS block comments', () => {
  const css = 'body{color:red}\n/*# sourceMappingURL=index.css.map */\n';
  const out = stripSourceMappingUrls(css, '.css');
  assert.ok(!out.includes('sourceMappingURL'));
  assert.ok(out.includes('body{color:red}'));
});

test('stripSourceMappingUrls removes HTML source-map comments', () => {
  const html =
    '<html><script>console.log(1)</script><!--# sourceMappingURL=x.js.map --></html>';
  const out = stripSourceMappingUrls(html, '.html');
  assert.ok(!out.includes('sourceMappingURL'));
  assert.ok(out.includes('<script>console.log(1)</script>'));
});

test('resolveGitSha prefers trimmed GIT_SHA env and falls back to git', () => {
  assert.equal(
    resolveGitSha({ env: { GIT_SHA: '  sha-from-env  ' }, cwd: '/tmp' }),
    'sha-from-env',
  );
  assert.equal(resolveGitSha({ env: {}, cwd: '/tmp' }), null); // /tmp is not a git repo
});

test('validateMapFile accepts a valid v3 map and rejects corrupt JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-kit-'));
  const good = path.join(dir, 'good.js.map');
  fs.writeFileSync(
    good,
    JSON.stringify({
      version: 3,
      sources: ['../src/a.ts'],
      mappings: 'AAAA',
      names: [],
    }),
  );
  const ok = validateMapFile(good);
  assert.equal(ok.map.version, 3);

  const bad = path.join(dir, 'bad.js.map');
  fs.writeFileSync(bad, '{ this is not json :::');
  assert.throws(
    () => validateMapFile(bad),
    (err) => err.code === 'MAP_CORRUPT' && err.exitCode === 3,
  );

  const shapeBad = path.join(dir, 'shape.js.map');
  fs.writeFileSync(shapeBad, JSON.stringify({ hello: 'world' }));
  assert.throws(() => validateMapFile(shapeBad), /not a valid source map/);
});

test('validateMapFile rejects a map larger than 32 MiB before reading it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-kit-large-'));
  const huge = path.join(dir, 'huge.js.map');
  // Sparse file: stat reports >32 MiB while consuming no real blocks.
  const fd = fs.openSync(huge, 'w');
  fs.ftruncateSync(fd, MAX_MAP_BYTES + 1);
  fs.closeSync(fd);
  const started = Date.now();
  assert.throws(
    () => validateMapFile(huge),
    (err) => err.code === 'MAP_TOO_LARGE' && err.exitCode === 3,
  );
  assert.ok(
    Date.now() - started < 5000,
    'oversize map validation must be instant',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
