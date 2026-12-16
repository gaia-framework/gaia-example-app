import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalAgentService } from "@gaia-framework/local-agent";
import { startPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { VirtualPiCamera, VirtualPiHardware } from "@gaia-framework/raspberry-pi-runtime/testing";
import { ApiSession, poll } from "./deviceAcceptanceApi.js";
import { stripTrailingSlash } from "./acceptanceUrls.js";

const apiBase = stripTrailingSlash(process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://localhost:3001/api/v1");
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://localhost:3000";
const api = new ApiSession(apiBase, origin, process.env.GAIA_ACCEPTANCE_API_KEY);
const temperature = "sensor.temperature.reading";
const motion = "sensor.motion.detected";

interface Watcher {
  id: string;
  status: string;
  engine?: string;
}

interface Check {
  status: string;
  decision: string | null;
  summary: string | null;
  deliveryStatus: string | null;
}

interface CameraMedia {
  id: string;
  origin: string;
  fileSize: number;
  status: string;
  metadata?: { source?: string; deviceId?: string; parentId?: string; parentType?: string };
}

interface Command {
  commandId?: string;
  kind: string;
  action: string;
  status: string;
}

async function cameraMedia(deviceId: string): Promise<CameraMedia[]> {
  const result = await api.request<{ items: CameraMedia[] }>("/media?limit=100&origin=connected_device&sort=newest");
  return result.items.filter(item => item.metadata?.deviceId === deviceId && item.metadata.source === "camera_snapshot");
}

async function post<T>(resource: string, body?: unknown): Promise<T> {
  return api.request(resource, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}

async function checks(watcherId: string): Promise<Check[]> {
  const result = await api.request<{ checks: Check[] }>(`/watchers/${watcherId}/checks`);
  return result.checks;
}

async function delivered(watcherId: string): Promise<Check> {
  const result = await poll(
    () => checks(watcherId),
    history => history.some(item => item.deliveryStatus === "delivered" || item.status === "failed"),
    90_000,
    `delivery for ${watcherId}`,
  );
  const check = result.find(item => item.deliveryStatus === "delivered" || item.status === "failed")!;
  assert.equal(check.status, "completed", check.summary || "The device watcher check failed.");
  assert.equal(check.decision, "notify");
  return check;
}

async function main() {
  await api.login(process.env.GAIA_ACCEPTANCE_EMAIL, process.env.GAIA_ACCEPTANCE_PASSWORD);

  const root = await mkdtemp(path.join(tmpdir(), "gaia-watcher-pi-"));
  const watcherIds: string[] = [];
  let deviceId: string | undefined;
  let runtime: LocalAgentService | undefined;

  async function createWatcher(definition: Record<string, unknown>) {
    const { watcher } = await post<{ watcher: Watcher }>("/watchers", definition);
    watcherIds.push(watcher.id);
    return watcher;
  }

  try {
    const device = { deviceName: "Watcher acceptance Pi", deviceKind: "raspberry_pi" };
    const enrollment = await post<{ userCode: string }>("/connected-devices/enrollments", {
      ...device, label: device.deviceName, runtimeKind: "local_agent", transport: "local_agent_websocket",
    });
    const credentials = await post<{ deviceId: string; deviceKey: string }>("/connected-devices/enrollments/redeem", {
      ...device, code: enrollment.userCode, platform: process.platform, client: { kind: "local-agent", version: "watcher-acceptance" },
    });
    deviceId = credentials.deviceId;
    runtime = await startPiRuntime({
      backendApiUrl: apiBase,
      deviceId,
      deviceKey: credentials.deviceKey,
      deviceName: device.deviceName,
      transport: "local_agent_websocket",
      hardware: new VirtualPiHardware({ motionSequence: [false] }),
      camera: new VirtualPiCamera({ payloadBytes: 512 * 1024 }),
      rootDir: root,
      temperatureEventIntervalMs: 1_000,
      motionPollIntervalMs: 60_000,
      eventDeliveryStorageDirectory: path.join(root, "events"),
      commandJournalStorageDirectory: path.join(root, "commands"),
      artifactDeliveryStorageDirectory: path.join(root, "artifacts"),
    });

    await poll(
      () => api.request<{ devices: { id: string; status: string; supportedEvents?: string[] }[] }>("/connected-devices"),
      result => result.devices.some(item =>
        item.id === deviceId && item.status === "online" && item.supportedEvents?.includes(temperature)),
      30_000,
      "Pi registration and advertised temperature events",
    );

    const native = await createWatcher({
      name: "Pi motion acceptance", instruction: "Capture a snapshot and notify me when this Pi detects motion.",
      observe: {
        kind: "device_rule", deviceId, eventType: motion, cooldownSeconds: 5, hourlyAttemptLimit: 5,
        effects: [
          {
            type: "invoke_device_action", target: { kind: "event_device" }, action: "camera_capture_image",
            payload: { width: 320, height: 240, timeoutMs: 120_000, reason: "watcher acceptance" },
            requiredPermission: "read", timeoutMs: 120_000,
          },
          { type: "notify", delivery: "notification_only", message: "Pi motion detected." },
        ],
      },
    });
    assert.equal(native.engine, "device_rule");

    const listRules = async () => (await api.request<{ rules: { id: string; enabled: boolean; triggerCount: number }[] }>(
      `/connected-devices/event-rules?deviceId=${deviceId}`,
    )).rules;
    const findNative = async () => (await listRules()).find(rule => rule.id === native.id);
    assert.equal((await findNative())?.enabled, true);
    await post(`/watchers/${native.id}/pause`);
    assert.equal((await findNative())?.enabled, false);
    await api.request(`/connected-devices/event-rules/${native.id}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
    assert.equal((await api.request<{ watcher: Watcher }>(`/watchers/${native.id}`)).watcher.status, "active");

    const motionReading = {
      sourceEventId: randomUUID(), occurredAt: new Date().toISOString(), event: motion, streamKey: "pir",
      payload: { sensorId: "pir", motion: true }, severity: "info" as const,
    };
    const incoming = runtime.emitDeviceEventTracked(motionReading);
    assert.equal(incoming.queued, true);
    const ack = await Promise.race([
      incoming.acknowledgment,
      delay(30_000, "timeout", { ref: false }),
    ]);
    assert.ok(ack === "accepted" || ack === "duplicate", `Unexpected motion acknowledgment ${ack}`);
    await delivered(native.id);
    assert.equal((await findNative())?.triggerCount, 1);
    const images = await poll(() => cameraMedia(credentials.deviceId), rows => rows.length > 0, 60_000, "published camera artifact");
    assert.equal(images.length, 1);
    assert.equal(images[0].origin, "connected_device");
    assert.equal(images[0].status, "ready");
    assert.equal(images[0].fileSize, 512 * 1024);
    const download = await api.response(`/media/${images[0].id}/download`);
    assert.match(download.headers.get("content-type") ?? "", /^image\/png/);
    const snapshot = Buffer.from(await download.arrayBuffer());
    assert.equal(snapshot.byteLength, images[0].fileSize);
    assert.equal(snapshot.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

    const eventDefinition = {
      instruction: "Notify me once when the bench falls below 23 Celsius.",
      repeat: "once",
      comparison: { field: "payload.celsius", operator: "below", value: 23 },
    };
    const eventSource = { kind: "device_event", deviceId, eventType: temperature };
    const differentStream = await createWatcher({
      ...eventDefinition, observe: { ...eventSource, streamKey: "ambient" },
    });
    const bench = await createWatcher({
      ...eventDefinition, observe: { ...eventSource, streamKey: "bench" },
    });
    const window = await createWatcher({
      instruction: "Review the bench readings together at the end of each window.",
      observe: { ...eventSource, streamKey: "bench" },
      schedule: { intervalSeconds: 8 },
      firstCheck: "baseline", repeat: "ongoing",
    });
    const benchCheck = await delivered(bench.id);
    assert.match(benchCheck.summary ?? "", /22\.4/);
    assert.equal((await checks(differentStream.id)).length, 0);

    const ambient = await createWatcher({
      instruction: "Check the ambient thermometer and notify me once below 22 Celsius.",
      observe: { kind: "tool", function: "sensor_read_temperature", arguments: { deviceId, sensorId: "ambient" } },
      repeat: "once", schedule: { intervalSeconds: 3 }, comparison: { field: "celsius", operator: "below", value: 22 },
    });
    const ambientCheck = await delivered(ambient.id);
    assert.match(ambientCheck.summary ?? "", /21\.7/);

    const windowHistory = await poll(
      () => checks(window.id),
      records => records.some(check => check.status === "completed" && check.decision === "quiet"),
      60_000,
      "a closed bench event window",
    );
    assert.equal(windowHistory.some(check => check.deliveryStatus === "delivered"), false);
    await post(`/watchers/${window.id}/pause`);

    const replay = runtime.emitDeviceEventTracked(motionReading);
    assert.equal(replay.queued, true);
    assert.equal(await Promise.race([replay.acknowledgment, delay(30_000, "timeout", { ref: false })]), "duplicate");
    const events = await api.request<{ events: { sourceEventId?: string }[] }>(
      `/connected-devices/${deviceId}/events?eventType=${motion}&limit=100`,
    );
    assert.equal(events.events.filter(event => event.sourceEventId === motionReading.sourceEventId).length, 1);

    const commands = await api.request<{ commands: Command[] }>(`/connected-devices/${deviceId}/commands?limit=20`);
    assert.ok(commands.commands.some(command =>
      command.action === "sensor_read_temperature" && ["success", "succeeded"].includes(command.status)));
    const captures = commands.commands.filter(command => command.action === "camera_capture_image" && command.kind === "device_command");
    assert.equal(captures.length, 1);
    assert.equal(captures[0].status, "succeeded");
    assert.equal(images[0].metadata?.parentType, "command");
    assert.equal(images[0].metadata?.parentId, captures[0].commandId);
    assert.deepEqual((await cameraMedia(deviceId)).map(image => image.id), [images[0].id]);
    assert.equal((await findNative())?.triggerCount, 1);
    assert.equal((await checks(native.id)).length, 1);

    for (const item of [ambient, bench]) {
      assert.equal((await api.request<{ watcher: Watcher }>(`/watchers/${item.id}`)).watcher.status, "completed");
      assert.equal((await checks(item.id)).filter(check => check.deliveryStatus === "delivered").length, 1);
    }

    console.log(JSON.stringify({
      nativeRule: native.id,
      benchEvent: benchCheck.summary,
      ambientRead: ambientCheck.summary,
      ignoredOtherStream: true,
      closedBenchWindow: true,
      captureCommand: captures[0].commandId,
      publishedMedia: images[0].id,
      replay: "duplicate",
    }));
  } finally {
    runtime?.stop();
    await delay(200);

    const failures: unknown[] = [];
    async function attempt(action: () => Promise<unknown>) {
      try { await action(); } catch (error) { failures.push(error); }
    }

    await Promise.all(watcherIds.map(id => attempt(() => api.request(`/watchers/${id}`, { method: "DELETE" }))));
    if (deviceId) {
      const id = deviceId;
      await attempt(async () => {
        const images = await cameraMedia(id);
        await Promise.all(images.map(image => attempt(() => api.request(`/media/${image.id}`, { method: "DELETE" }))));
      });
      await attempt(() => post(`/connected-devices/${id}/revoke`));
      await attempt(() => api.request(`/connected-devices/${id}`, { method: "DELETE" }));
    }
    await attempt(() => rm(root, { recursive: true, force: true }));
    if (!process.env.GAIA_ACCEPTANCE_API_KEY) await attempt(() => post("/auth/logout", {}));
    if (failures.length) throw new AggregateError(failures, "Pi watcher acceptance cleanup failed.");
  }
}

await main();
