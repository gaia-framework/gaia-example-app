// Run inside a disposable image with the self-hosting initializer mounted at /setup.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openApiMetadata } from './build/openapi/metadata.js';

assert.equal(process.getuid(), 10001);
for (const file of ['package.json', 'LICENSE', 'config.yaml', 'config.production.yaml']) {
  assert.equal(statSync(file).mode & 0o777, 0o444, file);
}
assert.equal(openApiMetadata.info.version, JSON.parse(readFileSync('package.json', 'utf8')).version);

// Check the native tools supplied by both Framework base paths.
for (const [command, flag] of [['deno', '--version'], ['ffmpeg', '-version'], ['chromium', '--version'], ['yt-dlp', '--version']]) {
  execFileSync(command, [flag], { timeout: 30_000 });
}

const base = 'http://127.0.0.1:3001';
execFileSync(process.execPath, ['/setup/init.ts', 'owner@example.test', '/app/tmp/host']);
process.loadEnvFile('/app/tmp/host/backend.env');

const backend = spawn(process.execPath, [
  '--expose-gc', '--import', './build/telemetry/instrumentation.js', 'build/index.js',
], {
  stdio: 'inherit',
  env: {
    ...process.env,
    GAIA_ENV: 'development',
    HOST: '127.0.0.1',
    JWT_ISSUER: base,
    DATABASE_TYPE: 'sqlite',
    SQLITE_FILENAME: '/app/data/test.sqlite',
    DATABASE_MIGRATIONS_MODE: 'auto',
    OPENAI_LLM_PROVIDER_ENABLED: 'false',
    DEFAULT_MODEL: 'example-provider/approval-demo',
    OTEL_SDK_DISABLED: 'true',
    LOG_LEVEL: 'error',
  },
});

async function waitForReady() {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    assert.equal(backend.exitCode, null, 'Backend exited before readiness');
    assert.equal(backend.signalCode, null, 'Backend terminated before readiness');
    const response = await fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (response?.ok) return;
    await delay(500);
  }
  assert.fail('Backend readiness timed out');
}

try {
  await waitForReady();
  const response = await fetch(`${base}/api/v1/custom-router/bar`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).message, 'Bar endpoint');
  console.log(`Backend ready and custom route verified on ${process.arch}`);
} finally {
  backend.kill('SIGTERM');
  setTimeout(() => backend.kill('SIGKILL'), 15_000).unref();
}
