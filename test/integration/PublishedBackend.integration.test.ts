import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats, { type FormatsPlugin } from 'ajv-formats';
import { dump, load } from 'js-yaml';
import type { createGaiaOpenApiDocument } from '@gaia-framework/backend-core/openapi';

// Allow for cold Windows dependency imports before the API begins listening.
const startupTimeoutMs = process.platform === 'win32' ? 300_000 : 180_000;

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

function signingEnvironment(issuer: string): NodeJS.ProcessEnv {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const kid = `consumer-${randomBytes(8).toString('hex')}`;
  return {
    JWT_ISSUER: issuer,
    AUTH_ACCESS_TOKEN_ACTIVE_KID: kid,
    AUTH_ACCESS_TOKEN_PRIVATE_KEY_PEM_BASE64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
    AUTH_ACCESS_TOKEN_PUBLIC_KEYS_JSON: JSON.stringify({
      [kid]: Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
    }),
    AUTH_REFRESH_TOKEN_HMAC_KEY: randomBytes(48).toString('base64url'),
    AUTH_CSRF_HMAC_KEY: randomBytes(48).toString('base64url'),
  };
}

async function waitForReady(child: ChildProcess, base: string): Promise<void> {
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Application exited before readiness');
    try {
      const response = await fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch { /* The child may still be importing packages or running migrations. */ }
    await delay(250);
  }
  throw new Error(`Application did not become ready within ${startupTimeoutMs / 1_000} seconds`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    await exited;
  } finally {
    clearTimeout(deadline);
  }
}

async function request(base: string, route: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(`${base}/api/v1${route}`, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as Record<string, unknown>;
  assert(response.ok, `${route}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}

async function waitForRun(base: string, id: string, headers: Record<string, string>, status: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const run = await request(base, `/runs/${id}`, headers);
    if (run.status === status || run.statusDetail === status) return run;
    assert(!['failed', 'cancelled', 'completed'].includes(String(run.status)), JSON.stringify(run));
    await delay(250);
  }
  throw new Error(`Run did not reach ${status}`);
}

async function createFixture(options: { apiBasePath?: string; openapiEnabled?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'gaia-published-consumer-'));
  const template = await readFile('config.yaml', 'utf8');
  await writeFile(join(directory, 'config.yaml'), template);
  await writeFile(join(directory, '.env'), '');
  const base = `http://127.0.0.1:${await reservePort()}`;
  const nonce = randomBytes(32).toString('hex');
  const email = `consumer-${nonce.slice(0, 20)}@example.test`;
  const password = `Consumer-${nonce.slice(0, 48)}!`;
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    if (process.env[name]) environment[name] = process.env[name];
  }
  for (const match of template.matchAll(/\$\{([A-Z0-9_]+)(?::-.*?)?\}/g)) {
    if (match[1].endsWith('_ENABLED')) environment[match[1]] = 'false';
    if (match[1].endsWith('_API_KEY') && !match[1].endsWith('_ALLOW_API_KEY')) {
      environment[match[1]] = 'fixture-unused';
    }
  }
  Object.assign(environment, signingEnvironment(base), {
    API_BASE_PATH: options.apiBasePath ?? '/api/v1',
    OPENAPI_ENABLED: String(options.openapiEnabled ?? true),
    HOST: '127.0.0.1', PORT: new URL(base).port, USE_HTTPS: 'false', NODE_ENV: 'production', GAIA_ENV: 'development',
    GAIA_FRAMEWORK_CONFIG_DIR: directory, DOTENV_CONFIG_PATH: join(directory, '.env'),
    API_BASE_URL: base, PUBLIC_API_BASE_URL: `${base}/api/v1`, FRONTEND_BASE_URL: base,
    ALLOWED_ORIGINS: base, FRONTEND_ALLOWED_URLS: base, AUTH_CLIENT_WEB_ALLOWED_ORIGIN_PRIMARY: base,
    GAIA_DEPLOYMENT_MODE: 'standalone', GAIA_PROCESS_ROLE: 'combined',
    DATABASE_TYPE: 'sqlite', SQLITE_FILENAME: join(directory, 'consumer.sqlite'), DATABASE_MIGRATIONS_MODE: 'auto',
    REDIS_ENABLED: 'false', QUEUE_PROVIDER: 'memory', GAIA_ROUTING_PROVIDER: 'local', GAIA_RATE_LIMIT_PROVIDER: 'memory',
    GAIA_AUTH_EMAIL_ENABLED: 'true', GAIA_ACCESS_MODE: 'restricted', INITIAL_OWNER_EMAIL: email, INITIAL_OWNER_PASSWORD: password,
    PASSWORD_RESET_TOKEN_HMAC_KEY: nonce, EMAIL_CONFIRMATION_TOKEN_HMAC_KEY: nonce, IDENTITY_LINK_TOKEN_HMAC_KEY: nonce,
    TOOL_APPROVALS_PROVIDER_CONTINUATION_ENCRYPTION_KEY: nonce,
    TOOL_APPROVALS_ENABLED: 'true', TOOLS_DEFAULTS_ENABLED: 'true',
    BLOB_STORAGE_ENABLED: 'true', BLOB_STORAGE_PROVIDER: 'filesystem',
    BLOB_STORAGE_FILESYSTEM_ROOT: join(directory, 'blobs'), BLOB_STORAGE_DELIVERY_SIGNING_KEY: nonce,
    OPENAI_API_KEY: 'fixture-unused', OPENAI_LLM_PROVIDER_ENABLED: 'true', DEFAULT_MODEL: 'example-provider/approval-demo',
    AZURE_SPEECH_KEY: 'fixture-unused', AZURE_SPEECH_REGION: 'eastus', AWS_DEFAULT_REGION: 'us-east-1',
    AWS_EC2_METADATA_DISABLED: 'true', OTEL_ENABLED: 'false', OTEL_SDK_DISABLED: 'true', MCP_ENABLED: 'false', LOG_LEVEL: 'error',
  });

  return { directory, base, email, password, environment };
}

function rawRequest(base: string, path: string, method: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method, headers }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.setTimeout(15_000, () => req.destroy(new Error('Custom route request timed out')));
    req.end(body);
  });
}

async function verifyCustomContracts(base: string, headers: Record<string, string>) {
  const offline = JSON.parse(await readFile('build/openapi/openapi.json', 'utf8')) as ReturnType<typeof createGaiaOpenApiDocument>;
  const reference = await fetch(`${base}/api/v1/openapi.json`);
  assert.equal(reference.status, 200);
  const served = await reference.json() as typeof offline;
  assert.deepEqual(served, offline, 'The complete live and generated documents must agree, including metadata');
  assert(offline.paths);
  assert(served.paths);
  const offlinePaths = offline.paths;
  const servedPaths = served.paths;
  assert(offlinePaths['/api/v1/admin/allowed-users/{email}']?.delete);
  for (const [path, item] of Object.entries(offlinePaths)) {
    assert.equal(item?.delete?.requestBody, undefined, `DELETE ${path} must not require a body`);
  }
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'] as const;
  const yaml = await fetch(`${base}/api/v1/openapi.yaml`);
  assert.deepEqual(load(await yaml.text()), served);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  (addFormats as unknown as FormatsPlugin)(ajv);
  ajv.addSchema(served, 'consumer-live');

  function validate(path: string, method: typeof methods[number], response: Awaited<ReturnType<typeof rawRequest>>) {
    const operation = servedPaths[path]?.[method];
    assert(operation, `Missing operation ${method} ${path}`);
    assert(operation.responses);
    const contract = operation.responses[response.status];
    assert(contract, `Undocumented ${response.status} for ${method} ${path}`);
    assert(!('$ref' in contract), 'The fixture expects inline response definitions');
    if (method === 'head' || response.status === 204) {
      assert.equal(response.body, '');
      assert.equal(contract.content, undefined);
      return;
    }
    assert.match(String(response.headers['content-type']), /^application\/json/);
    const pointer = path.replaceAll('~', '~0').replaceAll('/', '~1');
    const check = ajv.getSchema(`consumer-live#/paths/${pointer}/${method}/responses/${response.status}/content/application~1json/schema`);
    assert(check, `Missing response schema for ${method} ${path}`);
    assert(check(JSON.parse(response.body)), ajv.errorsText(check.errors));
  }

  for (const [path, item] of Object.entries(offlinePaths)) {
    if (!path.includes('/custom-router/') && !['/api/v1/foo2', '/api/v1/bar2'].includes(path)) continue;
    assert.deepEqual(servedPaths[path], item, `Offline and served contract differ for ${path}`);
    for (const method of methods) {
      if (!item[method]) continue;
      const response = await rawRequest(base, path, method.toUpperCase(), headers);
      assert.equal(response.status, method === 'options' ? 204 : 200, `${method} ${path}`);
      validate(path, method, response);
    }
  }

  for (const path of ['/api/v1/custom-router/foo', '/api/v1/foo2']) {
    const response = await rawRequest(base, path, 'GET');
    assert.equal(response.status, 401);
    validate(path, 'get', response);
  }
  const originDenied = await rawRequest(base, '/api/v1/custom-router/bar', 'GET', { origin: 'https://untrusted.example.test' });
  assert.equal(originDenied.status, 403);
  validate('/api/v1/custom-router/bar', 'get', originDenied);
  const malformed = await rawRequest(base, '/api/v1/custom-router/bar', 'GET', { 'content-type': 'application/json', 'content-length': '1' }, '{');
  assert.equal(malformed.status, 400);
  validate('/api/v1/custom-router/bar', 'get', malformed);
  for (const path of ['/api/v1/custom-router/foo', '/api/v1/custom-router/bar', '/api/v1/foo2', '/api/v1/bar2']) {
    assert.equal((await rawRequest(base, path, 'POST', headers)).status, 404);
    assert.equal((await rawRequest(base, `${path}/suffix`, 'GET', headers)).status, 404);
    const head = await rawRequest(base, path, 'HEAD', headers);
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal((await rawRequest(base, path, 'OPTIONS')).status, 204);
  }

  const html = await fetch(`${base}/api/v1/docs`);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /\/api\/v1\/docs\/scalar\.js/);
  const config = await fetch(`${base}/api/v1/docs/config.js`);
  assert.match(await config.text(), /"persistAuth":false/);
}

test('migration mode selects validation or application against the same database', async context => {
  const { directory, environment } = await createFixture();
  context.after(() => rm(directory, { recursive: true, force: true }));

  const migrate = (mode: string) => promisify(execFile)(process.execPath, [
    '--input-type=module', '--eval',
    "import { migrateGaiaDatabase } from '@gaia-framework/backend-core'; await migrateGaiaDatabase();",
  ], { env: { ...environment, DATABASE_MIGRATIONS_MODE: mode }, windowsHide: true });

  await migrate('disabled');
  await assert.rejects(migrate('validate'), /pending migration/);
  const configPath = join(directory, 'config.yaml');
  const registered = await readFile(configPath, 'utf8');
  const stock = load(registered) as { database: { migrations: { application?: object } } };
  delete stock.database.migrations.application;
  await writeFile(configPath, dump(stock));
  await migrate('auto');
  await migrate('validate');

  await writeFile(configPath, registered);
  await assert.rejects(migrate('validate'), /pending migration\(s\) for example_app_migrations/);
  await migrate('auto');
  await migrate('validate');

  const appDir = join(directory, 'upgrade-migrations');
  const upgrade = load(registered) as { database: { migrations: { application: { directory: string } } } };
  upgrade.database.migrations.application.directory = appDir;
  await writeFile(configPath, dump(upgrade));
  await migrate('disabled');
  await assert.rejects(migrate('validate'), /ENOENT/);
  await cp('build/migrations', appDir, { recursive: true });
  const next = join(appDir, '20261125000200_inventory_upgrade.cjs');
  await writeFile(next, "exports.up = async () => { throw new Error('inventory upgrade failed'); }; exports.down = async () => {};");
  await assert.rejects(migrate('auto'), /inventory upgrade failed/);
  await assert.rejects(migrate('validate'), /inventory_upgrade/);
  await writeFile(next, "exports.up = db => db.schema.alterTable('example_inventory_items', t => t.string('location')); exports.down = async () => {};");
  await migrate('auto');
  await migrate('validate');
});

test('standalone startup applies app migrations and a restart preserves inventory', { timeout: startupTimeoutMs * 2 }, async context => {
  const { directory, base, environment } = await createFixture();
  context.after(() => rm(directory, { recursive: true, force: true }));

  // Exercise the same SQLite defaults as a fresh Yarn checkout.
  delete environment.DATABASE_TYPE;
  delete environment.SQLITE_FILENAME;
  await cp('build/migrations', join(directory, 'build/migrations'), { recursive: true });
  const inventoryMigration = '20261125000100_create_example_inventory_items.js';
  let firstHistory: string[] = [];
  for (const firstStart of [true, false]) {
    const child = spawn(process.execPath, [resolve('build/index.js')], {
      cwd: directory, env: environment, stdio: 'ignore', windowsHide: true,
    });
    try {
      await waitForReady(child, base);
      const db = new DatabaseSync(join(directory, 'data', 'gaia.sqlite'));
      try {
        const history = db.prepare('SELECT name FROM example_app_migrations ORDER BY id').all().map(row => String(row.name));
        assert.equal(history.filter(name => name === inventoryMigration).length, 1);
        assert.equal(db.prepare('SELECT id FROM knex_migrations WHERE name = ?').get(inventoryMigration), undefined);
        if (firstStart) {
          firstHistory = history;
          db.prepare('INSERT INTO example_inventory_items (sku, name, quantity) VALUES (?, ?, ?)').run('S1', 'Sensor', 3);
        } else {
          assert.deepEqual(history, firstHistory);
        }
        assert.equal(db.prepare('SELECT quantity FROM example_inventory_items WHERE sku = ?').get('S1')?.quantity, 3);
      } finally {
        db.close();
      }
    } finally {
      await stopChild(child);
    }
  }
});

test('a replacement backend resumes an app-owned approval tool after sign-in', { timeout: startupTimeoutMs * 2 + 60_000 }, async context => {
  const { directory, base, email, password, environment } = await createFixture();
  // Exercise the shipped catalog while the approval test explicitly selects its local provider.
  delete environment.DEFAULT_MODEL;
  delete environment.OPENAI_LLM_PROVIDER_ENABLED;
  delete environment.RUN_DIAGNOSTICS_ENABLED;
  delete environment.RUN_FEEDBACK_ENABLED;
  delete environment.SUBAGENTS_ENABLED;
  delete environment.AGENT_TEAMS_ENABLED;
  delete environment.AGENT_TEAM_MESSAGING_ENABLED;
  delete environment.AGENT_TEAM_MAX_NOTES;
  delete environment.AGENT_TEAM_LEAD_REQUEST_RESERVE;
  delete environment.CONVERSATION_PINS_ENABLED;
  delete environment.CONVERSATION_PAGING_ENABLED;
  let output = '';
  const record = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-16_384);
  };
  const start = () => {
    const child = spawn(process.execPath, ['--expose-gc', '--import', './build/telemetry/instrumentation.js', 'build/index.js'], {
      env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    return child;
  };
  let child = start();
  context.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
  try {
    await waitForReady(child, base);
    assert.equal((await fetch(`${base}/api/v1/custom-router/bar`)).status, 200);
    assert.equal((await fetch(`${base}/api/v1/custom-router/foo`)).status, 401);
    for (const route of ['/realtime', '/realtime/sessions']) {
      const response = await fetch(`${base}/api/v1${route}`, {
        method: 'POST', signal: AbortSignal.timeout(15_000),
      });
      assert.equal(response.status, 401, `Anonymous ${route} must be rejected before provider access`);
    }
    const login = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-gaia-client': 'gaia-web' },
      body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(login.status, 200);
    const { csrfToken } = await login.json() as { csrfToken: string };
    const headers = {
      cookie: login.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
      origin: base, 'x-gaia-client': 'gaia-web', 'x-gaia-csrf': csrfToken, 'Content-Type': 'application/json',
    };
    for (const route of ['/realtime', '/realtime/sessions']) {
      const response = await fetch(`${base}/api/v1${route}`, {
        method: 'POST', headers: { cookie: headers.cookie, origin: base, 'x-gaia-client': 'gaia-web' },
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(response.status, 403, `Cookie-authenticated ${route} must require CSRF`);
    }
    await verifyCustomContracts(base, headers);

    const code = await fetch(`${base}/api/v1/code/capabilities`, {
      headers, signal: AbortSignal.timeout(15_000),
    });
    assert.equal(code.status, 404, 'Installing the backend package alone must leave Code sessions disabled');

    const experience = await request(base, '/runs/experience/config', headers);
    assert.equal(experience.inspectionEnabled, true);
    assert.equal(experience.conversationInspectionEnabled, true);
    assert.equal(experience.sampleRate, 0);
    assert.equal(experience.coverageEnabled, false);

    async function assertMuseCatalog(enabled: boolean) {
      for (const type of ['image', 'video']) {
        const { models } = await request(base, '/models?type=' + type, headers);
        assert(Array.isArray(models));
        assert.equal(models.some(item => item.id === 'meta/muse-' + type + '-2.0'), enabled);
      }
    }

    const defaults = await request(base, '/agent-teams', headers);
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.messaging, false);

    await assertMuseCatalog(false);
    const catalog = await request(base, '/models', headers);
    assert.equal(catalog.defaultModel, 'openai/gpt-6.2-sol');
    assert(Array.isArray(catalog.models));
    assert(catalog.models.some(model => model.id === catalog.defaultModel));
    const model = 'example-provider/approval-demo';
    const tool = 'approval_required_send_demo_message';
    const pending = [];
    for (const decision of ['approve', 'reject'] as const) {
      const conversation = await request(base, '/conversations', headers, { title: 'Recovery ' + decision, model });
      assert.equal(conversation.messagePagingSupported, true);
      assert.equal(conversation.pinRevision, 0);
      assert.equal(conversation.pinnedAt, null);

      // Separate transcript retention from the demo router's last-command semantics.
      for (let index = 0; index < 8; index++) {
        const saved = await fetch(`${base}/api/v1/conversations/${conversation.id}/messages`, {
          method: 'POST', headers, signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ content: [{ type: 'text', text: 'History ' + index }] }),
        });
        assert.equal(saved.status, 200);
      }
      const run = await request(base, '/runs', headers, {
        conversationId: conversation.id, model, tools: [{ name: tool }], providerStreamingEnabled: true,
        content: [{ type: 'text', text: 'approval demo' }],
      });
      assert.equal(typeof run.runId, 'string');
      const runId = String(run.runId);
      await waitForRun(base, runId, headers, 'waiting_for_approval');
      const path = '/runs/' + runId;
      const recovery = await request(base, path + '/recovery', headers);
      const approval = recovery.pendingApproval as { approvalRequestId: string };
      assert.equal(typeof approval?.approvalRequestId, 'string');
      pending.push({ decision, runId, path, conversationId: conversation.id, approvalId: approval.approvalRequestId });
    }

    await stopChild(child);
    environment.OPENAI_LLM_PROVIDER_ENABLED = 'false';
    delete environment.OPENAI_API_KEY;
    environment.DEFAULT_MODEL = model;
    // Enable discovery with a dummy key. This test never requests generation.
    environment.META_API_KEY = 'fixture-unused';
    environment.META_IMAGES_PROVIDER_ENABLED = 'true';
    environment.META_VIDEOS_PROVIDER_ENABLED = 'true';
    environment.SUBAGENTS_ENABLED = 'true';
    environment.AGENT_TEAMS_ENABLED = 'true';
    environment.AGENT_TEAM_MAX_TASKS = '12';
    environment.AGENT_TEAM_LEAD_REQUEST_RESERVE = '2';
    child = start();
    await waitForReady(child, base);

    const teams = await request(base, '/agent-teams', headers);
    assert.equal(teams.enabled, true);
    assert.equal(teams.messaging, false);
    assert(teams.limits && typeof teams.limits === 'object' && 'maxTasks' in teams.limits);
    assert.equal(teams.limits.maxTasks, 12);
    assert('maxNotes' in teams.limits && 'leadRequestReserve' in teams.limits);
    assert.equal(teams.limits.maxNotes, 128);
    assert.equal(teams.limits.leadRequestReserve, 2);

    await assertMuseCatalog(true);
    const offlineCatalog = await request(base, '/models', headers);
    assert.equal(offlineCatalog.defaultModel, model);
    assert(Array.isArray(offlineCatalog.models));
    const chatModels = offlineCatalog.models.filter(item => item.type === 'llm');
    assert(chatModels.length > 0);
    assert(chatModels.every(item => item.id.startsWith('example-provider/')));

    const db = new DatabaseSync(join(directory, 'consumer.sqlite'), { readOnly: true });
    try {
      for (const { decision, runId, path, conversationId, approvalId } of pending) {
        const snapshot = db.prepare('SELECT payload FROM run_execution_snapshots WHERE runId = ?').get(runId);
        const { execution, trimmedMessageHistory } = JSON.parse(String(snapshot?.payload));
        assert.equal(execution.context.mode, 'auto');
        assert.equal(trimmedMessageHistory.length, 9);
        assert.equal(trimmedMessageHistory[0].content[0].text, 'History 0');
        assert.equal(trimmedMessageHistory.at(-1).content[0].text, 'approval demo');
        const recovery = await request(base, path + '/recovery', headers);
        assert.equal((recovery.pendingApproval as { approvalRequestId: string })?.approvalRequestId, approvalId);
        await request(base, path + '/approvals/' + approvalId + '/' + decision, headers, {});
        await waitForRun(base, runId, headers, 'completed');

        const inspection = await request(base, path + '/inspection', headers);
        assert.equal(inspection.runId, runId);
        assert.equal(inspection.feedbackEnabled, true);

        const summary = await request(base, `/runs/conversations/${conversationId}/inspection`, headers);
        assert.equal(summary.conversationId, conversationId);
        assert(Array.isArray(summary.turns));
        assert.deepEqual(summary.turns.map(turn => turn.runId), [runId]);
        assert.equal(summary.turns[0].status, 'completed');
        assert.equal(summary.toolCalls, 1);

        const result = await request(base, path + '/result', headers);
        const body = JSON.stringify(result);
        if (decision === 'approve') assert.match(body, /demo-[a-f0-9]{16}/);
        else assert.doesNotMatch(body, /demo-[a-f0-9]{16}/);

        const invocations = db.prepare('SELECT status FROM tool_invocations WHERE runId = ? AND functionName = ?')
          .all(runId, tool);
        assert.deepEqual(invocations.map(row => row.status), [decision === 'approve' ? 'completed' : 'rejected']);
      }
    } finally {
      db.close();
    }

    await request(base, '/auth/logout', headers, {});
    await stopChild(child);
    if (process.platform !== 'win32') {
      assert.equal(child.exitCode, 0, 'Backend did not drain successfully on SIGTERM');
    }
  } catch (error) {
    throw new Error(`Consumer integration failed. Isolated application output:\n${output}`, { cause: error });
  } finally {
    try {
      await stopChild(child);
    } finally {
      assert.equal(dirname(directory), resolve(tmpdir()));
      assert(basename(directory).startsWith('gaia-published-consumer-'));
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('custom prefixes work with API documentation disabled', { timeout: startupTimeoutMs + 30_000 }, async context => {
  const { directory, base, environment } = await createFixture({ apiBasePath: '/example/v2', openapiEnabled: false });
  const child = spawn(process.execPath, ['build/index.js'], {
    env: environment, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  context.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-8192); });
  child.stderr.on('data', chunk => { output = (output + chunk.toString()).slice(-8192); });
  try {
    await waitForReady(child, base);
    for (const path of ['/custom-router/bar', '/bar2']) {
      const response = await fetch(`${base}/example/v2${path}`);
      assert.equal(response.status, 200);
    }
    assert.equal((await fetch(`${base}/example/v2/foo2`)).status, 401);
    for (const path of ['/docs', '/openapi.json', '/openapi.yaml']) {
      assert.equal((await fetch(`${base}/example/v2${path}`)).status, 404);
    }
    assert.equal((await fetch(`${base}/api/v1/bar2`)).status, 404);
  } catch (error) {
    throw new Error(`Custom-prefix consumer fixture failed:\n${output}`, { cause: error });
  } finally {
    await stopChild(child);
    assert.equal(dirname(directory), resolve(tmpdir()));
    assert(basename(directory).startsWith('gaia-published-consumer-'));
    await rm(directory, { recursive: true, force: true });
  }
});
