import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const suitePath = fileURLToPath(new URL("../../build-test/test/acceptance/realtime-media/RealtimeMedia.acceptance.js", import.meta.url));
test("the synthetic WHIP publisher requires HTTPS unless explicitly configured for local HTTP", async () => {
  const { publisherTransportArgs, DockerSyntheticWhipPublisher } = await import(
    new URL("./support/DockerSyntheticWhipPublisher.js", pathToFileURL(suitePath)).href
  );
  const http = "http://localhost:8080/whip";
  for (const flag of [undefined, "false", "1", "TRUE", "true "]) {
    assert.throws(() => publisherTransportArgs(http, flag), /requires HTTPS/);
  }
  const publisher = new DockerSyntheticWhipPublisher();
  const grant = { endpoint: "file:///secret", bearerToken: "never-send" };
  await assert.rejects(publisher.start({ grant }, new AbortController().signal), /Invalid synthetic publisher endpoint/);
  assert.throws(() => publisher.checkTransport(), /Invalid synthetic publisher endpoint/);
  await publisher.cleanup();

  assert.deepEqual(publisherTransportArgs(http, "true"), ["--env", "GAIA_ACCEPTANCE_ALLOW_INSECURE_HTTP=true"]);
  for (const flag of [undefined, "true"]) {
    assert.deepEqual(publisherTransportArgs("https://ingress.example.test/whip?room=1", flag), []);
    for (const endpoint of ["invalid", "https:///whip", "file:///tmp/whip", "ftp://example.test", "https://user:secret@example.test",
      "https://example.test/#secret", "https://example.test/\nsecret"]) {
      assert.throws(() => publisherTransportArgs(endpoint, flag), (error: Error) =>
        /publisher/.test(error.message) && !error.message.includes("secret"));
    }
  }
});

const assertionsUrl = new URL("./support/RealtimeMediaAssertions.js", pathToFileURL(suitePath));

test("only an explicitly allowed interrupted recording can fail without publishing media", async () => {
  const { trackRecording } = await import(assertionsUrl.href);
  const mediaIds = new Set<string>();
  const failed = { id: "recording", state: "failed", failureCode: "provider_egress_failed" };

  assert.throws(() => trackRecording(failed, false, mediaIds), /provider_egress_failed/);
  assert.throws(() => trackRecording({ ...failed, mediaId: "unexpected" }, true, mediaIds), /unexpectedly published/);
  assert.throws(() => trackRecording({ id: "recording", state: "ready" }, true, mediaIds), /did not publish/);
  trackRecording(failed, true, mediaIds);
  assert.equal(mediaIds.size, 0);
});

test("recording and snapshot checks track cleanup in order and require both device media entries", async () => {
  const { trackRecording, trackSnapshot, assertDeviceMediaListed } = await import(assertionsUrl.href);
  const mediaIds = new Set<string>();
  const recording = { id: "recording", state: "ready", mediaId: "clip" };
  trackRecording(recording, false, mediaIds);
  const snapshot = { mediaId: "still", mimeType: "image/jpeg", fileSize: 1200, width: 1280, height: 720 };
  for (const invalid of [{ mimeType: "image/png" }, { fileSize: 0 }, { width: 0 }, { height: 0 }]) {
    assert.throws(() => trackSnapshot({ ...snapshot, ...invalid }, mediaIds), assert.AssertionError);
  }
  assert.deepEqual([...mediaIds], ["clip"]);
  trackSnapshot(snapshot, mediaIds);
  assert.deepEqual([...mediaIds], ["clip", "still"]);

  const clip = { id: "clip", origin: "connected_device" };
  const still = { id: "still", origin: "connected_device" };
  assert.throws(() => assertDeviceMediaListed([clip], recording, snapshot), /Snapshot is missing/);
  assert.throws(() => assertDeviceMediaListed([still, { ...clip, origin: "upload" }], recording, snapshot), /Recording is missing/);
  assertDeviceMediaListed([still, clip], recording, snapshot);
});

test("allowing interruption keeps the snapshot mandatory and still tracks any successful recording", async () => {
  const { trackRecording, trackSnapshot, assertDeviceMediaListed } = await import(assertionsUrl.href);
  const mediaIds = new Set<string>();
  const failed = { id: "recording", state: "failed", mediaId: null };
  const snapshot = { mediaId: "still", mimeType: "image/jpeg", fileSize: 1200, width: 1280, height: 720 };
  trackRecording(failed, true, mediaIds);
  trackSnapshot(snapshot, mediaIds);
  assert.deepEqual([...mediaIds], ["still"]);
  assert.throws(() => assertDeviceMediaListed([], failed, snapshot), /Snapshot is missing/);
  const items = [{ id: "still", origin: "connected_device" }];
  assertDeviceMediaListed(items, failed, snapshot);

  const successful = { id: "retry", state: "ready", mediaId: "clip" };
  trackRecording(successful, true, mediaIds);
  assert.ok(mediaIds.has("clip"));
  assert.throws(() => assertDeviceMediaListed(items, successful, snapshot), /Recording is missing/);
});

let directory: string;
let hookPath: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "gaia-realtime-suite-"));
  hookPath = join(directory, "scenario-hook.ts");
  const source = `
    let now = Date.now();
    Date.now = () => now;
    let calls = 0;
    export async function runRealtimeMediaScenario(signal, interrupt) {
      if (!(signal instanceof AbortSignal)) throw Error('Missing cycle cancellation');
      const call = ++calls;
      console.log('fixture:start:' + call + ':interrupt=' + interrupt);
      await new Promise(resolve => setTimeout(resolve, process.env.REALTIME_SUITE_FIXTURE_TIMEOUT === 'true' ? 80 : 5));
      now += 20_001;
      if (process.env.REALTIME_SUITE_FIXTURE_FAILURE === 'true' && call === 1) {
        throw Error(process.env.REALTIME_SUITE_FIXTURE_ERROR || 'token=fixture-sensitive https://private.example.test/path');
      }
      console.log('fixture:cleaned:' + call);
    }
  `;
  const timeoutSource = `
    import test from 'node:test';
    export default (name, options, callback) => test(name, options, context => callback(new Proxy(context, {
      get(target, property) {
        if (property === 'test') return (name, options, callback) => target.test(name, { ...options, timeout: 30 }, callback);
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    })));
  `;
  await writeFile(hookPath, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (process.env.REALTIME_SUITE_USE_REAL_SCENARIO !== 'true' && specifier.endsWith('/support/RealtimeMediaScenario.js')) {
          return { url: 'fixture:realtime-media', shortCircuit: true };
        }
        if (process.env.REALTIME_SUITE_PUBLISHER_CLEANUP_FAILURE === 'true' && specifier.endsWith('/DockerSyntheticWhipPublisher.js')) {
          return { url: 'fixture:publisher', shortCircuit: true };
        }
        if (process.env.REALTIME_SUITE_FIXTURE_TIMEOUT === 'true' && specifier === 'node:test' && context.parentURL.endsWith('/RealtimeMedia.acceptance.js')) {
          return { url: 'fixture:node-test', shortCircuit: true };
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        const sources = {
          'fixture:realtime-media': ${JSON.stringify(source)},
          'fixture:node-test': ${JSON.stringify(timeoutSource)},
          'fixture:publisher': 'export class DockerSyntheticWhipPublisher { async cleanup() { throw Error("fixture cleanup failed"); } }',
        };
        return url in sources ? { format: 'module', source: sources[url], shortCircuit: true } : next(url, context);
      },
    });
  `);
});

after(async () => {
  assert.equal(dirname(directory), resolve(tmpdir()));
  assert(basename(directory).startsWith("gaia-realtime-suite-"));
  await rm(directory, { recursive: true, force: true });
});

function runSuite(settings: NodeJS.ProcessEnv = {}, interceptScenario = true) {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  for (const name of Object.keys(environment)) {
    if (name.startsWith("GAIA_ACCEPTANCE_") || name === "GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE") {
      delete environment[name];
    }
  }

  return new Promise<{ code: number | string; output: string }>(resolve => {
    const arguments_ = interceptScenario || settings.REALTIME_SUITE_PUBLISHER_CLEANUP_FAILURE === "true"
      ? ["--import", pathToFileURL(hookPath).href, "--test", suitePath]
      : ["--test", suitePath];

    execFile(process.execPath, arguments_, {
      env: { ...environment, ...settings, REALTIME_SUITE_USE_REAL_SCENARIO: String(!interceptScenario) },
      windowsHide: true,
      timeout: 15_000,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
  });
}

test("realtime-media discovery skips live infrastructure without explicit opt-in", async () => {
  const result = await runSuite();
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /SKIP|skipped/i);
  assert.doesNotMatch(result.output, /fixture:start/);
});

test("one-shot acceptance runs exactly one scenario without automatic interruption", async () => {
  const result = await runSuite({ GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true" });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.output.match(/fixture:start:/g)?.length, 1);
  assert.match(result.output, /fixture:start:1:interrupt=false/);
});

test("soak mode repeats the same scenario until its duration expires", async () => {
  const result = await runSuite({
    GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
    GAIA_ACCEPTANCE_SOAK_SECONDS: "60",
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.output.match(/fixture:start:/g)?.length, 3);
  assert.match(result.output, /fixture:start:3:interrupt=true/);
});

test("a failed soak stops new batches, drains its sibling and redacts diagnostics", async () => {
  const result = await runSuite({
    GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
    GAIA_ACCEPTANCE_SOAK_SECONDS: "60",
    GAIA_ACCEPTANCE_SOAK_CONCURRENCY: "2",
    REALTIME_SUITE_FIXTURE_FAILURE: "true",
  });
  assert.notEqual(result.code, 0);
  assert.equal(result.output.match(/fixture:start:/g)?.length, 2);
  assert.match(result.output, /fixture:cleaned:2/);
  assert.doesNotMatch(result.output, /fixture-sensitive|private\.example/);
});

test("failure reporting removes complete authorization and quoted credentials", async () => {
  const result = await runSuite({
    GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
    REALTIME_SUITE_FIXTURE_FAILURE: "true",
    REALTIME_SUITE_FIXTURE_ERROR: [
      'request failed:',
      'Authorization: Bearer opaque-secret-123',
      'authorization=Basic encoded-credential-456',
      'password="multiple secret words"',
      "secret='another private phrase'",
      'token="escaped \\"private\\" value"',
    ].join('\n'),
  });

  assert.notEqual(result.code, 0);
  assert.match(result.output, /request failed/);
  assert.doesNotMatch(result.output, /opaque-secret|encoded-credential|multiple secret|another private|private.*value/);
  assert.equal(result.output.match(/\[redacted\]/g)?.length, 5, result.output);
});

test("invalid soak settings fail before a scenario can contact infrastructure", async () => {
  const result = await runSuite({
    GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
    GAIA_ACCEPTANCE_SOAK_SECONDS: "1",
  });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /must be 0 or between 60 and 7200/);
  assert.doesNotMatch(result.output, /fixture:start/);
});

test("a cycle that resolves after its timeout stops new soak batches after cleanup", async () => {
  const result = await runSuite({
    GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
    GAIA_ACCEPTANCE_SOAK_SECONDS: "60",
    REALTIME_SUITE_FIXTURE_TIMEOUT: "true",
  });
  assert.notEqual(result.code, 0);
  assert.equal(result.output.match(/fixture:start:/g)?.length, 1, result.output);
  assert.match(result.output, /fixture:cleaned:1/);
});

for (const failPublisherCleanup of [false, true]) {
  test(`the actual scenario cleans up rejected sign-in state with publisher cleanup failure=${failPublisherCleanup}`, async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ code: "invalid_credentials" }));
    });
    const stateDirectory = join(directory, `scenario-state-${failPublisherCleanup}`);
    await mkdir(stateDirectory);

    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert(address && typeof address !== "string");

      const result = await runSuite({
        GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE: "true",
        GAIA_ACCEPTANCE_API_BASE: `http://127.0.0.1:${address.port}/api/v1`,
        GAIA_ACCEPTANCE_EMAIL: "fixture@example.test",
        GAIA_ACCEPTANCE_PASSWORD: "fixture-only",
        REALTIME_SUITE_PUBLISHER_CLEANUP_FAILURE: String(failPublisherCleanup),
        TMPDIR: stateDirectory, TMP: stateDirectory, TEMP: stateDirectory,
      }, false);

      assert.notEqual(result.code, 0);
      assert.match(result.output, failPublisherCleanup ? /fixture cleanup failed/ : /401 \(invalid_credentials\)/);
      assert.deepEqual(requests, ["POST /api/v1/auth/login"]);
      assert.deepEqual(await readdir(stateDirectory), []);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
