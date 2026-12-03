import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run the actual entrypoint with isolated services and signals, without opening a database.
const entrypoint = ts.transpileModule(
  readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function startApplication(backend: { start(): Promise<unknown>; shutdown(): Promise<void> }) {
  const exits: number[] = [];
  const errors: unknown[][] = [];
  const signals = Object.assign(new EventEmitter(), {
    env: { NODE_ENV: 'production' },
    exit(code: number) { exits.push(code); },
  });
  const modules: Record<string, unknown> = {
    dotenv: {},
    '@gaia-framework/backend-core': {
      createGaiaBackend: () => ({
        configureRouters: () => backend,
      }),
    },
    './backendOptions.js': { createBackendOptions: () => ({}) },
    './routers/registerRouters.js': { registerRouters() {} },
  };
  const finished: Promise<void> = runInNewContext(`(async () => { ${entrypoint} })()`, {
    exports: {},
    require(name: string) {
      assert.ok(name in modules, `Unexpected entrypoint import: ${name}`);
      return modules[name];
    },
    process: signals,
    console: { info() {}, error(...args: unknown[]) { errors.push(args); } },
  });

  return { signals, exits, errors, finished };
}

const flushSignals = () => new Promise<void>(resolve => setImmediate(resolve));

test('shutdown during startup waits for ownership and closes exactly once', async () => {
  const events: string[] = [];
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const app = startApplication({
    async start() {
      events.push('starting');
      await started;
      events.push('ready');
    },
    async shutdown() { events.push('stopped'); },
  });

  app.signals.emit('SIGTERM');
  app.signals.emit('SIGINT');
  await flushSignals();
  assert.deepEqual(events, ['starting']);
  assert.deepEqual(app.exits, []);
  ready();
  await app.finished;
  await flushSignals();
  assert.deepEqual(events, ['starting', 'ready', 'stopped']);
  assert.deepEqual(app.exits, [0]);
});

test('a running backend stays up until a signal and drains only once', async () => {
  let stops = 0;
  const app = startApplication({
    async start() {},
    async shutdown() { stops++; },
  });

  await app.finished;
  assert.equal(stops, 0);
  assert.deepEqual(app.exits, []);
  app.signals.emit('SIGINT');
  app.signals.emit('SIGTERM');
  await flushSignals();
  assert.equal(stops, 1);
  assert.deepEqual(app.exits, [0]);
});

test('startup failure still releases prepared resources and preserves the failure', async () => {
  const failure = new Error('Media startup failed');
  let stops = 0;
  const app = startApplication({
    async start() { throw failure; },
    async shutdown() { stops++; },
  });

  await app.finished;
  assert.equal(stops, 1);
  assert.equal(app.errors[0][1], failure);
  assert.deepEqual(app.exits, [1]);
});

test('shutdown failures reach the caller and are not retried implicitly', async () => {
  const failure = new Error('Drain failed');
  let stops = 0;
  const app = startApplication({
    async start() {},
    async shutdown() { stops++; throw failure; },
  });

  await app.finished;
  app.signals.emit('SIGTERM');
  app.signals.emit('SIGINT');
  await flushSignals();
  assert.equal(stops, 1);
  assert.equal(app.errors[0][1], failure);
  assert.deepEqual(app.exits, [1]);
});

test('cleanup failure after startup failure reports both errors', async () => {
  const startupFailure = new Error('Startup failed');
  const shutdownFailure = new Error('Cleanup failed');
  const app = startApplication({
    async start() { throw startupFailure; },
    async shutdown() { throw shutdownFailure; },
  });

  await app.finished;
  assert.deepEqual(app.errors.map(args => args[1]), [startupFailure, shutdownFailure]);
  assert.deepEqual(app.exits, [1]);
});
