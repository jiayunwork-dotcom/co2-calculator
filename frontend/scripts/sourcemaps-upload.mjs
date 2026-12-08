#!/usr/bin/env node
// `npm run sourcemaps:upload` implementation (the npm script name is the
// existing entry point; this file is its implementation).
//
// Contract (see scripts/sourcemaps-kit.mjs):
//   * GIT_SHA env (or `git rev-parse --short HEAD`) is the release being
//     uploaded and must equal the version recorded by the latest build in
//     dist/current-release.json. A mismatch aborts BEFORE spawning the CLI.
//   * Every selected map is parsed and size-checked (<= 32 MiB) first; a
//     corrupt/oversize map aborts within seconds and is never sent.
//   * The selected publish + maps are copied into an isolated snapshot and the
//     CLI uploads that snapshot, so a rebuild in the same worktree while the
//     CLI is reading cannot change the files being uploaded.
//   * The publish directory dist/spa is only ever read; uploads and retries
//     never modify its bytes.
//
// Requires `glitchtip-cli` on PATH (official binary from
// https://gitlab.com/glitchtip/glitchtip-cli or a compatible test double) and
// the usual GlitchTip/Sentry configuration in env or the CLI config file
// (GLITCHTIP_ORG/GLITCHTIP_PROJECT are passed as flags; the CLI also reads
// SENTRY_URL / SENTRY_AUTH_TOKEN / SENTRY_ORG / SENTRY_PROJECT).

import { spawn } from 'node:child_process';
import {
  prepareUpload,
  removeStaging,
  resolveGitSha,
  SourceMapWorkflowError,
} from './sourcemaps-kit.mjs';

const cliName = 'glitchtip-cli';

function runCli({ stagingDir, release }) {
  const args = [
    'sourcemaps',
    'upload',
    stagingDir,
    '--release',
    release,
    // Keep the historical flag shape of the npm script so existing CI env
    // wiring (GLITCHTIP_ORG / GLITCHTIP_PROJECT) keeps working.
    '--org',
    process.env.GLITCHTIP_ORG ?? '',
    '--project',
    process.env.GLITCHTIP_PROJECT ?? '',
  ];

  return new Promise((resolve) => {
    const child = spawn(cliName, args, {
      stdio: 'inherit',
      env: process.env,
    });

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        console.error(
          `[sourcemaps:upload] "${cliName}" was not found on PATH. Install the GlitchTip CLI ` +
            '(https://gitlab.com/glitchtip/glitchtip-cli/-/releases) or put a compatible ' +
            'glitchtip-cli executable on PATH.',
        );
        finish({ code: 127, signal: null });
      } else {
        console.error(
          `[sourcemaps:upload] failed to start ${cliName}: ${err.message}`,
        );
        finish({ code: 1, signal: null });
      }
    });

    child.on('exit', (code, signal) => finish({ code, signal }));

    // Forward termination signals so a Ctrl-C / CI cancel stops the upload
    // instead of orphaning the CLI.
    const forward = (signal) => {
      try {
        child.kill(signal);
      } catch {
        /* child already gone */
      }
    };
    process.once('SIGINT', () => forward('SIGINT'));
    process.once('SIGTERM', () => forward('SIGTERM'));
  });
}

async function main() {
  const requestedSha = resolveGitSha();

  let snapshot;
  try {
    snapshot = prepareUpload({ requestedSha });
  } catch (err) {
    if (err instanceof SourceMapWorkflowError) {
      console.error(`[sourcemaps:upload] ${err.message}`);
      process.exit(err.exitCode);
    }
    console.error(`[sourcemaps:upload] ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  }

  // Set the exit code and return normally so the `finally` below always removes
  // the private snapshot - even when glitchtip-cli fails (retry path). Calling
  // process.exit() from inside the try would terminate before cleanup runs.
  let exitCode = 0;
  try {
    const result = await runCli(snapshot);
    if (result.signal) {
      console.error(
        `[sourcemaps:upload] glitchtip-cli terminated by signal ${result.signal}`,
      );
      exitCode = 1;
    } else if (result.code !== 0) {
      exitCode = result.code ?? 1;
    } else {
      console.log(
        `[sourcemaps:upload] upload for release ${snapshot.release} finished.`,
      );
    }
  } finally {
    // The CLI has exited by now; drop the private snapshot. dist/spa and the
    // per-SHA map store are never touched by this command.
    removeStaging(snapshot.stagingDir);
  }
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error(
    `[sourcemaps:upload] unexpected error: ${err && err.stack ? err.stack : err}`,
  );
  process.exit(1);
});
