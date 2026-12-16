import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const script = fileURLToPath(new URL('../../infra/compose/self-hosted/init.ts', import.meta.url));

const app = fileURLToPath(new URL('../../', import.meta.url));

test('fresh self-hosting settings render the app, frontend, database and Redis', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'example-compose-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));

  const host = join(temporary, 'host');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GAIA_|COMPOSE_)/i.test(name)));
  Object.assign(env, { GAIA_HOST_DIR: host, GAIA_OWNER_EMAIL: 'owner@example.test', GAIA_FRONTEND_IMAGE: 'example-web:test' });
  const init = () => execFileSync(process.execPath, ['scripts/self-host.ts', 'init'], { cwd: app, env });
  init();
  const configPath = join(host, 'backend.env');
  const original = await readFile(configPath, 'utf8');
  init();
  assert.equal(await readFile(configPath, 'utf8'), original);

  const settings = parseEnv(original);
  assert.equal(settings.OPENAI_API_KEY, '');
  assert.equal(settings.DEFAULT_MODEL, undefined);
  assert.equal(settings.BLOB_STORAGE_PROVIDER, 'filesystem');
  const output = execFileSync('docker', ['compose', '--env-file', join(host, '.env'), '-f', 'infra/compose/self-hosted/compose.yaml',
    'config', '--format', 'json'], { env, cwd: app, encoding: 'utf8' });
  const { services, name } = JSON.parse(output);
  assert.equal(name, parseEnv(await readFile(join(host, '.env'), 'utf8')).COMPOSE_PROJECT_NAME);
  assert.deepEqual(Object.keys(services).sort(), ['backend', 'db', 'frontend', 'redis']);
  assert.equal(resolve(services.backend.build.context), resolve(app));
  assert.equal(services.backend.build.target, 'self-hosted');
  assert.equal(services.frontend.image, env.GAIA_FRONTEND_IMAGE);
  assert.ok(services.backend.volumes.some((v: { type: string; target: string }) => v.type === 'volume' && v.target === '/app/data'));
  assert.equal(services.backend.environment.POSTGRES_DATABASE_URL, 'db');
  assert.equal(services.backend.environment.REDIS_URL, 'redis://redis:6379');
  for (const name of ['db', 'redis', 'backend']) assert.equal(services[name].ports, undefined);
});

test('a restrictive umask keeps secrets private and the fresh empty overlay readable by the runtime', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-init-modes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'host');
  execFileSync(process.execPath, [
    '--import', 'data:text/javascript,process.umask(0o077)', script, 'owner@example.test', target,
  ]);
  const mode = async (file: string) => (await stat(join(target, file))).mode & 0o777;
  assert.equal(await mode('.'), 0o700);
  assert.equal(await mode('.env'), 0o600);
  assert.equal(await mode('backend.env'), 0o600);
  assert.equal(await mode('config.production.local.yaml'), 0o644);
});

test('an interruption before publication leaves no partial installation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-init-interrupt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'host');
  const interrupt = `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    fs.rename = async () => { throw new Error('interrupted before publication'); };
    syncBuiltinESMExports();`;
  const args = [script, 'owner@example.test', target];
  assert.throws(() => execFileSync(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(interrupt), ...args], { stdio: 'pipe' }), /interrupted before publication/);
  await assert.rejects(stat(target), { code: 'ENOENT' });
  execFileSync(process.execPath, args);
  assert.ok(parseEnv(await readFile(join(target, '.env'), 'utf8')).GAIA_DB_PASSWORD);
});

test('explicit recovery of an interrupted legacy install preserves keys and operator settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-init-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'host');
  const args = ['owner@example.test', target];
  const run = (...flags: string[]) => execFileSync(process.execPath, [script, ...(flags.length ? [...flags, target] : args)], { stdio: 'pipe' });
  run();
  const backend = join(target, 'backend.env');
  const original = await readFile(backend, 'utf8');
  const hostEnv = join(target, '.env');
  await rm(hostEnv);
  const yaml = join(target, 'config.production.local.yaml');
  await writeFile(yaml, '# operator settings\n');
  assert.throws(() => run(), /Restore .env from backup/);
  run('--resume');
  assert.equal(await readFile(backend, 'utf8'), original);
  assert.equal(await readFile(yaml, 'utf8'), '# operator settings\n');
  const restored = await readFile(hostEnv, 'utf8');
  assert.ok(parseEnv(restored).GAIA_DB_PASSWORD);
  assert.throws(() => run('--resume'), /already exists/);
  assert.equal(await readFile(hostEnv, 'utf8'), restored);
});

test('initialization requires a dedicated directory and recognizes GAIA settings before recovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-host-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'pipe' });
  assert.throws(() => run('owner@example.test', '.'), /dedicated host directory/);
  const target = join(root, 'host');
  run('owner@example.test', target);
  await rm(join(target, '.env'));
  await writeFile(join(target, 'backend.env'), 'APP_NAME=another-app\n');
  assert.throws(() => run('--resume', target), /original GAIA backend.env/);
  assert.equal(await readFile(join(target, 'backend.env'), 'utf8'), 'APP_NAME=another-app\n');
  await assert.rejects(stat(join(target, '.env')), { code: 'ENOENT' });
});

test('custom paths through directory aliases retain the chosen path and respect the physical directory boundary', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-host-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const disk = join(root, 'disk');
  const cwd = join(disk, 'work');
  await mkdir(cwd, { recursive: true });
  const alias = join(root, 'mounted-disk');
  await symlink(disk, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: 'pipe' });
  assert.throws(() => run('owner@example.test', join(alias, 'work')), /dedicated host directory/);
  const target = join(alias, 'new parent', 'settings');
  run('owner@example.test', target);
  const host = parseEnv(await readFile(join(disk, 'new parent', 'settings', '.env'), 'utf8'));
  assert.equal(host.GAIA_HOST_DIR, target.replaceAll('\\', '/'));
  if (process.platform !== 'win32') {
    await rm(join(target, '.env'));
    await chmod(target, 0o770);
    assert.throws(() => run('--resume', target), /operator-owned directory/);
    await assert.rejects(stat(join(target, '.env')), { code: 'ENOENT' });
  }
});

test('recovery refuses a directory alias at the host itself without touching the original', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gaia-recovery-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, 'original host');
  const alias = join(root, 'alias');
  execFileSync(process.execPath, [script, 'owner@example.test', original]);
  const backend = join(original, 'backend.env');
  const before = await readFile(backend, 'utf8');
  await rm(join(original, '.env'));
  await symlink(original, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => execFileSync(process.execPath, [script, '--resume', alias], { stdio: 'pipe' }),
    /Host path already exists/);
  assert.equal(await readFile(backend, 'utf8'), before);
  await assert.rejects(stat(join(original, '.env')), { code: 'ENOENT' });
});

test('launcher and Compose honor private and shell project and image settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'example-precedence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = join(root, 'host');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GAIA_|COMPOSE_)/i.test(key)));
  Object.assign(env, { GAIA_HOST_DIR: host, GAIA_FRONTEND_IMAGE: 'unused:fixture' });
  execFileSync(process.execPath, [script, 'owner@example.test', host], { env });
  const file = join(host, '.env');
  const original = await readFile(file, 'utf8');
  const previousName = parseEnv(original).COMPOSE_PROJECT_NAME;
  const withoutProject = original.replace(/^COMPOSE_PROJECT_NAME=.*$/m, '');
  const override = join(host, 'compose.override.yaml');
  // Stop at the launcher's image preflight. The tag identifies the settings Compose received.
  await writeFile(override, 'services:\n  frontend:\n    image: gaia-precedence-test.invalid/${COMPOSE_PROJECT_NAME}:${GAIA_BACKEND_IMAGE:-automatic}\n');
  for (const [project, image, shell] of [
    [previousName, 'automatic', false], ['private-project', 'private-image', false], ['shell-project', 'shell-image', true],
  ] as const) {
    await writeFile(file, image === 'automatic' ? withoutProject : withoutProject +
      '\nCOMPOSE_PROJECT_NAME=private-project\nGAIA_BACKEND_IMAGE=private-image\n');
    if (shell) Object.assign(env, { COMPOSE_PROJECT_NAME: project, GAIA_BACKEND_IMAGE: image });
    const expected = `gaia-precedence-test.invalid/${project}:${image}`;
    assert.throws(() => execFileSync(process.execPath, ['scripts/self-host.ts', 'up'], { cwd: app, env, stdio: 'pipe' }),
      (error: Error) => error.message.includes('to its tag: ' + expected));
    if (image !== 'automatic') {
      const config = execFileSync('docker', ['compose', '--env-file', file, '-f', 'infra/compose/self-hosted/compose.yaml',
        '-f', override, 'config', '--format', 'json'], { env, cwd: app, encoding: 'utf8' });
      const model = JSON.parse(config);
      assert.equal(model.name, project);
      assert.equal(model.services.backend.image, image);
      assert.equal(model.services.frontend.image, expected);
      assert.equal(model.volumes.pgdata.name, project + '_pgdata');
    }
  }
});
