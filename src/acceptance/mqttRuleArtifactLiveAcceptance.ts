import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeviceRuntimeMqttCredential, LocalAgentService } from "@gaia-framework/local-agent";
import { startPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { VirtualPiCamera, VirtualPiHardware } from "@gaia-framework/raspberry-pi-runtime/testing";
import {
  prepareAcceptanceMqttEnrollment,
  type AcceptanceMqttProvider,
} from "./mqttAcceptanceCredentials.js";

const apiBase = stripTrailingSlash(
  process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:3001/api/v1",
);
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://127.0.0.1:3000";
const apiKey = process.env.GAIA_ACCEPTANCE_API_KEY?.trim();
const email = apiKey ? undefined : requireEnvironment("GAIA_ACCEPTANCE_EMAIL");
const password = apiKey ? undefined : requireEnvironment("GAIA_ACCEPTANCE_PASSWORD");

interface RedeemedMqttDevice {
  deviceId: string;
  deviceKey: string;
  mqtt: DeviceRuntimeMqttCredential;
}

interface CommandHistoryItem {
  commandId?: string;
  kind: "action_audit" | "device_command";
  action: string;
  status: string;
}

interface EventRule {
  id: string;
  triggerCount: number;
  lastError?: string | null;
}

interface MediaItem {
  id: string;
  origin: string;
}

async function main(): Promise<void> {
  const api = new ApiSession(apiBase, origin, apiKey);
  const storageRoot = await mkdtemp(path.join(tmpdir(), "gaia-mqtt-rule-artifact-"));
  let runtime: LocalAgentService | undefined;
  let deviceId: string | undefined;
  let ruleId: string | undefined;
  let createdMediaIds: string[] = [];
  await api.login(email, password);

  try {
    const provider = resolveProvider();
    const redeemed = await enrollDevice(api, provider);
    deviceId = redeemed.deviceId;
    const registered = deferred<void>();
    runtime = await startPiRuntime({
      backendApiUrl: apiBase,
      deviceKey: redeemed.deviceKey,
      deviceId,
      deviceName: "MQTT rule artifact acceptance",
      transport: "mqtt",
      mqtt: redeemed.mqtt,
      hardware: new VirtualPiHardware(),
      camera: new VirtualPiCamera({ payloadBytes: 512 * 1024 }),
      temperatureEventIntervalMs: 60_000,
      motionPollIntervalMs: 60_000,
      eventDeliveryStorageDirectory: path.join(storageRoot, "events"),
      commandJournalStorageDirectory: path.join(storageRoot, "commands"),
      artifactDeliveryStorageDirectory: path.join(storageRoot, "artifacts"),
      onDeviceRegistered: () => registered.resolve(),
    });
    await withTimeout(registered.promise, 30_000, "MQTT rule artifact runtime registration timed out");

    const mediaBefore = await listConnectedDeviceMedia(api);
    const rule = await api.request<{ rule: EventRule }>("/connected-devices/event-rules", {
      method: "POST",
      body: JSON.stringify({
        name: "MQTT production artifact acceptance",
        enabled: true,
        deviceId,
        eventType: "sensor.motion.detected",
        cooldownSeconds: 5,
        failureBackoffSeconds: 5,
        hourlyAttemptLimit: 5,
        effects: [{
          type: "invoke_device_action",
          target: { kind: "event_device" },
          action: "camera_capture_image",
          payload: { width: 320, height: 240, timeoutMs: 120_000, reason: "acceptance" },
          requiredPermission: "read",
          timeoutMs: 120_000,
        }],
      }),
    });
    ruleId = rule.rule.id;

    const receipt = runtime.emitDeviceEventTracked({
      event: "sensor.motion.detected",
      streamKey: "acceptance-motion",
      payload: { motion: true, sensorId: "acceptance-pir", source: "acceptance" },
      severity: "info",
    });
    assert.equal(receipt.queued, true, "Durable motion event was not queued.");
    const acknowledgment = await withTimeout(
      receipt.acknowledgment,
      30_000,
      "Durable motion event acknowledgment timed out",
    );
    assert.ok(
      acknowledgment === "accepted" || acknowledgment === "duplicate",
      `Durable motion event was ${acknowledgment}.`,
    );

    const completedCommand = await poll(async () => {
      const response = await api.request<{ commands: CommandHistoryItem[] }>(
        `/connected-devices/${encodeURIComponent(deviceId!)}/commands?limit=20`,
      );
      return response.commands.find(command => command.kind === "device_command"
        && command.action === "camera_capture_image"
        && command.status === "succeeded");
    }, Boolean, 180_000, "successful rule-driven camera command");

    const completedRule = await poll(async () => {
      const response = await api.request<{ rules: EventRule[] }>(
        `/connected-devices/event-rules?deviceId=${encodeURIComponent(deviceId!)}`,
      );
      return response.rules.find(candidate => candidate.id === ruleId && candidate.triggerCount >= 1);
    }, Boolean, 30_000, "successful Device Rule execution");
    assert.equal(completedRule?.lastError ?? null, null);

    const mediaAfter = await poll(
      () => listConnectedDeviceMedia(api),
      items => items.some(item => !mediaBefore.some(previous => previous.id === item.id)),
      30_000,
      "connected-device Media publication",
    );
    createdMediaIds = mediaAfter
      .filter(item => !mediaBefore.some(previous => previous.id === item.id))
      .map(item => item.id);
    assert.equal(createdMediaIds.length, 1, "Expected exactly one rule-driven connected-device Media item.");

    process.stdout.write(`${JSON.stringify({
      deviceId,
      ruleId,
      commandId: completedCommand?.commandId,
      eventAcknowledgment: acknowledgment,
      ruleTriggerCount: completedRule?.triggerCount,
      commandStatus: completedCommand?.status,
      mediaPublished: createdMediaIds.length,
    })}\n`);
  } finally {
    if (ruleId) await api.request(`/connected-devices/event-rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" }).catch(() => undefined);
    runtime?.stop();
    await delay(250);
    if (deviceId) {
      await api.request(`/connected-devices/${encodeURIComponent(deviceId)}/revoke`, { method: "POST" }).catch(() => undefined);
      await api.request(`/connected-devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    for (const mediaId of createdMediaIds) {
      await api.request(`/media/${encodeURIComponent(mediaId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    await rm(storageRoot, { recursive: true, force: true });
  }
}

async function enrollDevice(api: ApiSession, provider: AcceptanceMqttProvider): Promise<RedeemedMqttDevice> {
  const enrollment = await api.request<{ userCode: string }>("/connected-devices/enrollments", {
    method: "POST",
    body: JSON.stringify({
      label: "MQTT rule artifact acceptance",
      deviceKind: "raspberry_pi",
      deviceName: "mqtt-rule-artifact-acceptance",
      runtimeKind: "local_agent",
      transport: "mqtt",
      expiresInMinutes: 15,
    }),
  });
  const material = await prepareAcceptanceMqttEnrollment(provider, enrollment.userCode);
  const redeemed = await api.request<RedeemedMqttDevice>("/connected-devices/enrollments/redeem", {
    method: "POST",
    body: JSON.stringify({
      code: enrollment.userCode,
      deviceName: "mqtt-rule-artifact-acceptance",
      deviceKind: "raspberry_pi",
      platform: process.platform,
      client: { kind: "local-agent", version: "mqtt-rule-artifact-acceptance" },
      mqttCertificateProof: material.certificateProof,
    }),
  }, false);
  const mqtt = material.bindCredential(redeemed.mqtt);
  assert.equal(mqtt.protocolVersion, 5);
  return { ...redeemed, mqtt };
}

function resolveProvider(): AcceptanceMqttProvider {
  const provider = process.env.GAIA_ACCEPTANCE_MQTT_PROVIDER?.trim();
  if (provider === "generic" || provider === "azure_event_grid") return provider;
  throw new Error("GAIA_ACCEPTANCE_MQTT_PROVIDER must be generic or azure_event_grid.");
}

async function listConnectedDeviceMedia(api: ApiSession): Promise<MediaItem[]> {
  const response = await api.request<{ items: MediaItem[] }>("/media?limit=100&origin=connected_device&sort=newest");
  return response.items;
}

class ApiSession {
  private readonly cookies = new Map<string, string>();
  private csrfToken?: string;

  constructor(
    private readonly endpoint: string,
    private readonly requestOrigin: string,
    private readonly apiKey?: string,
  ) {}

  async login(loginEmail?: string, loginPassword?: string): Promise<void> {
    if (this.apiKey) return;
    if (!loginEmail || !loginPassword) throw new Error("Email and password are required without an API key.");
    const response = await this.request<{ csrfToken: string }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: loginEmail, password: loginPassword, type: "cookie", clientId: "gaia-web" }),
    }, false);
    this.csrfToken = response.csrfToken;
  }

  async request<T = unknown>(pathName: string, init: RequestInit = {}, includeCsrf = true): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    headers.set("Origin", this.requestOrigin);
    headers.set("X-GAIA-Client", "gaia-web");
    if (this.apiKey) headers.set("X-API-Key", this.apiKey);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    if (!this.apiKey && this.cookies.size) headers.set("Cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    if (!this.apiKey && includeCsrf && method !== "GET" && method !== "HEAD" && this.csrfToken) headers.set("X-CSRF-Token", this.csrfToken);

    const response = await fetch(`${this.endpoint}${pathName}`, { ...init, headers });
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(";", 1);
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GAIA API request failed: ${response.status} ${body.slice(0, 500)}`);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }
}

async function poll<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
