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
import { stripTrailingSlash } from "./acceptanceUrls.js";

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
  id: string;
  commandId?: string;
  kind: "action_audit" | "device_command";
  action: string;
  status: string;
  transport?: string;
}

interface RunRecovery {
  status: string;
  pendingApproval?: { approvalRequestId: string } | null;
}

interface MediaListResponse {
  items: Array<{ id: string; origin: string }>;
}

async function main(): Promise<void> {
  const api = new CookieSession(apiBase, origin, apiKey);
  const storageRoot = await mkdtemp(path.join(tmpdir(), "gaia-mqtt-cancel-"));
  let runtime: LocalAgentService | undefined;
  await api.login(email, password);
  const mqttProvider = await resolveMqttProvider(api);

  try {
    const redeemed = await enrollDevice(api, mqttProvider);
    const registered = deferred<void>();
    runtime = await startPiRuntime({
      backendApiUrl: apiBase,
      deviceKey: redeemed.deviceKey,
      deviceId: redeemed.deviceId,
      deviceName: "MQTT cancellation acceptance",
      transport: "mqtt",
      mqtt: redeemed.mqtt,
      hardware: new VirtualPiHardware(),
      camera: new VirtualPiCamera({ payloadBytes: 5 * 1024 * 1024 }),
      temperatureEventIntervalMs: 60_000,
      eventDeliveryStorageDirectory: path.join(storageRoot, "events"),
      commandJournalStorageDirectory: path.join(storageRoot, "commands"),
      artifactDeliveryStorageDirectory: path.join(storageRoot, "artifacts"),
      onDeviceRegistered: () => registered.resolve(),
    });
    await withTimeout(registered.promise, 30_000, "MQTT cancellation runtime registration timed out");

    const mediaBefore = await listConnectedDeviceMedia(api);
    const runId = await createCameraRun(api, redeemed.deviceId);
    const waiting = await waitForRecovery(api, runId, value => Boolean(value.pendingApproval));
    assert.ok(waiting.pendingApproval, "Camera cancellation Run never reached approval.");
    await api.request(
      `/runs/${runId}/approvals/${waiting.pendingApproval.approvalRequestId}/approve`,
      { method: "POST" },
    );

    // The device receives the command within the same broker turn; the small
    // delay lets the first chunks enter the spool without waiting on the
    // slower command-history projection.
    await delay(250);
    await api.request(`/runs/${runId}/cancel`, { method: "POST" });

    const terminal = await waitForRecovery(
      api,
      runId,
      value => value.status === "cancelled" || value.status === "failed" || value.status === "completed",
    );
    assert.equal(terminal.status, "cancelled", `Canceled camera Run ended as ${terminal.status}.`);
    const canceledCommand = await waitForCommand(
      api,
      redeemed.deviceId,
      command => command.kind === "device_command"
        && command.action === "camera_capture_image"
        && command.status === "canceled",
    );

    await delay(1_000);
    const mediaAfter = await listConnectedDeviceMedia(api);
    assert.deepEqual(mediaAfter, mediaBefore, "Canceled camera upload published connected-device Media.");
    await assertArtifactSpoolEmpty(path.join(storageRoot, "artifacts"));

    process.stdout.write(`${JSON.stringify({
      deviceId: redeemed.deviceId,
      runId,
      commandId: canceledCommand.commandId,
      commandStatus: canceledCommand.status,
      mediaPublished: 0,
      artifactSpoolEmpty: true,
    })}\n`);
  } finally {
    runtime?.stop();
    await delay(100);
    await rm(storageRoot, { recursive: true, force: true });
  }
}

async function enrollDevice(api: CookieSession, mqttProvider: AcceptanceMqttProvider): Promise<RedeemedMqttDevice> {
  const enrollment = await api.request<{ userCode: string }>("/connected-devices/enrollments", {
    method: "POST",
    body: JSON.stringify({
      label: "MQTT camera cancellation acceptance",
      deviceKind: "raspberry_pi",
      deviceName: "mqtt-cancellation-acceptance",
      runtimeKind: "local_agent",
      transport: "mqtt",
      expiresInMinutes: 15,
    }),
  });
  const material = await prepareAcceptanceMqttEnrollment(mqttProvider, enrollment.userCode);
  const redeemed = await api.request<RedeemedMqttDevice>("/connected-devices/enrollments/redeem", {
    method: "POST",
    body: JSON.stringify({
      code: enrollment.userCode,
      deviceName: "mqtt-cancellation-acceptance",
      deviceKind: "raspberry_pi",
      platform: process.platform,
      client: { kind: "local-agent", version: "mqtt-cancellation-acceptance" },
      mqttCertificateProof: material.certificateProof,
    }),
  }, false);
  const mqtt = material.bindCredential(redeemed.mqtt);
  assert.equal(mqtt.protocolVersion, 5);
  return { ...redeemed, mqtt };
}

async function resolveMqttProvider(api: CookieSession): Promise<AcceptanceMqttProvider> {
  const configuredProvider = process.env.GAIA_ACCEPTANCE_MQTT_PROVIDER?.trim();
  if (configuredProvider === "generic" || configuredProvider === "azure_event_grid") {
    return configuredProvider;
  }
  if (configuredProvider) {
    throw new Error("GAIA_ACCEPTANCE_MQTT_PROVIDER must be generic or azure_event_grid.");
  }
  const response = await api.request<{ runtimes: Array<{ supportedTransports?: string[]; mqttProvider?: AcceptanceMqttProvider }> }>(
    "/connected-devices/device-runtimes",
  );
  return response.runtimes.find(runtime => runtime.supportedTransports?.includes("mqtt"))?.mqttProvider ?? "generic";
}

async function createCameraRun(api: CookieSession, deviceId: string): Promise<string> {
  const conversation = await api.request<{ id: string }>("/conversations", {
    method: "POST",
    body: JSON.stringify({ title: "MQTT cancellation acceptance", model: "example-provider/approval-demo" }),
  });
  const run = await api.request<{ runId: string }>("/runs", {
    method: "POST",
    body: JSON.stringify({
      conversationId: conversation.id,
      model: "example-provider/approval-demo",
      content: [{ type: "text", text: `pi acceptance camera device=${deviceId}` }],
      tools: [{ name: "camera_capture_snapshot" }],
      providerStreamingEnabled: false,
    }),
  });
  return run.runId;
}

async function waitForRecovery(
  api: CookieSession,
  runId: string,
  predicate: (value: RunRecovery) => boolean,
): Promise<RunRecovery> {
  return poll(async () => api.request<RunRecovery>(`/runs/${runId}/recovery`), predicate, 180_000, "Run state");
}

async function waitForCommand(
  api: CookieSession,
  deviceId: string,
  predicate: (command: CommandHistoryItem) => boolean,
  pollIntervalMs = 500,
): Promise<CommandHistoryItem> {
  return poll(async () => {
    const response = await api.request<{ commands: CommandHistoryItem[] }>(
      `/connected-devices/${deviceId}/commands?limit=20`,
    );
    return response.commands.find(predicate);
  }, value => Boolean(value), 60_000, "device command", pollIntervalMs) as Promise<CommandHistoryItem>;
}

async function listConnectedDeviceMedia(api: CookieSession): Promise<string[]> {
  const media = await api.request<MediaListResponse>("/media?limit=100&origin=connected_device&sort=newest");
  return media.items.map(item => item.id).sort((left, right) => left.localeCompare(right, "en"));
}

async function assertArtifactSpoolEmpty(storageDirectory: string): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  try {
    const entries = await readdir(storageDirectory, { recursive: true });
    assert.equal(entries.filter(entry => entry.endsWith(".json") || entry.endsWith(".bin")).length, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function poll<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  label: string,
  pollIntervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

class CookieSession {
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
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (this.cookies.size > 0) {
      headers.set("Cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    if (includeCsrf && method !== "GET" && method !== "HEAD" && this.csrfToken) {
      headers.set("X-GAIA-CSRF", this.csrfToken);
    }
    const response = await fetch(`${this.endpoint}${pathName}`, { ...init, headers });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";", 1);
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const text = await response.text();
    const payload = text ? safeJson(text) : {};
    if (!response.ok) {
      const code = isRecord(payload) && typeof payload.code === "string" ? payload.code : "unknown";
      throw new Error(`GAIA ${method} ${pathName} failed with ${response.status} (${code}).`);
    }
    return payload as T;
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return {}; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

await main();
