import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { rootCertificates } from 'node:tls';
import test from 'node:test';

test('proxy startup loads CA trust before Node and preserves literal environment values', () => {
  const require = createRequire(import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const prefix = manifest.scripts['start:proxy'].split(' node ')[0].split(' ');
  assert.equal(prefix.shift(), 'dotenv');
  const cli = require.resolve('dotenv-cli/cli.js');
  const directory = mkdtempSync(join(tmpdir(), 'gaia-proxy-test-'));
  try {
    const certificate = join(directory, 'local ca.crt');
    writeFileSync(certificate, rootCertificates[0]);
    writeFileSync(join(directory, '.env'), `NODE_EXTRA_CA_CERTS="${certificate.replaceAll('\\', '/')}"\nGAIA_PROXY_LITERAL="literal$GAIA_PROXY_OVERRIDE"\nGAIA_PROXY_OVERRIDE=file\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, GAIA_PROXY_OVERRIDE: 'shell' };
    delete env.NODE_EXTRA_CA_CERTS;
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = `${join(dirname(dirname(cli)), '.bin')}${delimiter}${env[pathKey] ?? ''}`;
    const probe = `const assert=require('node:assert/strict');
      assert.equal(require('node:tls').getCACertificates('extra').length,1);
      assert.equal(process.env.GAIA_PROXY_LITERAL,'literal$GAIA_PROXY_OVERRIDE');
      assert.equal(process.env.GAIA_PROXY_OVERRIDE,'shell');
      assert.equal(process.env.HOST,'127.0.0.1');`;
    const probePath = join(directory, 'probe.cjs');
    writeFileSync(probePath, probe);
    const result = spawnSync(process.execPath, [cli, ...prefix, process.execPath, probePath], {
      cwd: directory, env, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
