import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('root Compose renders with public defaults and accepts private env overrides', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'example-compose-dev-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  for (const name of ['docker-compose.yml', '.env.backend.example', '.env.frontend.example', '.env.dashboard.example']) {
    await copyFile(new URL('../../' + name, import.meta.url), join(cwd, name));
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(COMPOSE_|GAIA_|DATABASE_|POSTGRES_|VITE_|SERVER_NAME$|API_URL$)/i.test(key)));
  const render = (...options: string[]) => JSON.parse(execFileSync('docker', [
    'compose', ...options, '-p', 'example-dev-test', '--profile', '*', 'config', '--format', 'json',
  ], { cwd, env, encoding: 'utf8' }));

  const { services, volumes } = render();
  assert.equal(services.backend.environment.DATABASE_TYPE, 'pg');
  assert.equal(services.backend.environment.POSTGRES_DATABASE_URL, 'db');
  assert.equal(services.backend.depends_on.db.condition, 'service_healthy');
  assert.ok(services.db.healthcheck.test);
  for (const service of ['backend', 'db', 'neo4j']) {
    assert.ok(Object.hasOwn(services[service].networks, 'gaia-network'));
  }
  for (const service of ['db', 'neo4j']) {
    assert.ok(Object.hasOwn(services[service].networks, 'default'));
  }
  const publishedPorts = {
    db: [5432], redis: [6379], neo4j: [7474, 7687], mailpit: [1025, 8025],
  };
  type PublishedPort = { host_ip: string; published: string; target: number };
  for (const [service, expected] of Object.entries(publishedPorts)) {
    assert.ok(Object.hasOwn(services[service].networks, 'gaia-network'));
    const ports: PublishedPort[] = services[service].ports;
    assert.deepEqual(ports.map(port => port.target).sort((a, b) => a - b), expected);
    for (const port of ports) {
      assert.equal(port.host_ip, '127.0.0.1');
      assert.equal(port.published, String(port.target));
    }
  }
  assert.equal(services.neo4j.environment.NEO4J_AUTH, 'neo4j/test1234');
  assert.ok(Object.hasOwn(volumes, 'backend-data'));
  assert.ok(services.backend.volumes.some((v: { source: string; target: string; type: string }) =>
    v.type === 'volume' && v.source === 'backend-data' && v.target === '/app/data'));
  for (const [name, port] of [['frontend', 3002], ['dashboard', 3000]] as const) {
    assert.equal(services[name].environment.VITE_API_BASE_URL, 'http://localhost:' + port);
    assert.equal(services[name].environment.API_URL, 'http://gaia_api');
  }

  const dev = join(cwd, '.data', 'compose-dev');
  await mkdir(dev, { recursive: true });
  await writeFile(join(dev, 'backend.env'), 'DATABASE_TYPE=sqlite\nSQLITE_FILENAME=/app/data/existing.sqlite\n');
  assert.equal(render().services.backend.environment.DATABASE_TYPE, 'sqlite');

  await writeFile(join(cwd, '.env'), 'POSTGRES_DATABASE_URL=custom-db\nPOSTGRES_USER=custom-user\n');
  await writeFile(join(cwd, '.env.frontend'), 'SERVER_NAME=chat.example.test\n');
  await writeFile(join(cwd, '.env.dashboard'), 'SERVER_NAME=admin.example.test\n');
  const overridden = render().services;
  assert.equal(overridden.backend.environment.POSTGRES_DATABASE_URL, 'custom-db');
  assert.equal(overridden.backend.environment.POSTGRES_USER, 'custom-user');
  assert.equal(overridden.db.environment.POSTGRES_USER, 'custom-user');
  assert.equal(overridden.frontend.environment.SERVER_NAME, 'chat.example.test');
  assert.equal(overridden.dashboard.environment.SERVER_NAME, 'admin.example.test');

  // A separate interpolation file must not discard the service's existing .env settings.
  await writeFile(join(cwd, 'ports.env'), [
    'GAIA_DEV_POSTGRES_BIND_ADDRESS=192.0.2.1',
    'GAIA_DEV_REDIS_BIND_ADDRESS=192.0.2.2',
    'GAIA_DEV_NEO4J_BIND_ADDRESS=192.0.2.3',
    'GAIA_DEV_MAILPIT_BIND_ADDRESS=192.0.2.4',
    'GAIA_DEV_NEO4J_PASSWORD=local-test-password',
  ].join('\n'));
  const custom = render('--env-file', 'ports.env').services;
  assert.equal(custom.backend.environment.SQLITE_FILENAME, '/app/data/existing.sqlite');
  assert.equal(custom.backend.environment.POSTGRES_DATABASE_URL, 'custom-db');
  for (const [service, address] of Object.entries({
    db: '192.0.2.1', redis: '192.0.2.2', neo4j: '192.0.2.3', mailpit: '192.0.2.4',
  })) {
    for (const port of custom[service].ports) assert.equal(port.host_ip, address);
  }
  assert.equal(custom.neo4j.environment.NEO4J_AUTH, 'neo4j/local-test-password');
});
