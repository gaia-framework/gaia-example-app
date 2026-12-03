import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  type DeviceRuntimeMqttCredential,
  createMqttDeviceTransport,
  type ConnectedDeviceTransportSession,
} from "@gaia-framework/local-agent";
import {
  prepareAcceptanceMqttEnrollment,
  type AcceptanceMqttProvider,
} from "./mqttAcceptanceCredentials.js";

const apiBase = stripTrailingSlash(
  process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:3201/api/v1",
);
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://127.0.0.1:3200";
const apiKey = process.env.GAIA_ACCEPTANCE_API_KEY?.trim();
const email = apiKey ? undefined : requireEnvironment("GAIA_ACCEPTANCE_EMAIL");
const password = apiKey ? undefined : requireEnvironment("GAIA_ACCEPTANCE_PASSWORD");
const fleetSize = boundedInteger("GAIA_ACCEPTANCE_MQTT_FLEET_SIZE", 100, 1, 250);
const holdMilliseconds = boundedInteger("GAIA_ACCEPTANCE_MQTT_HOLD_MS", 30_000, 0, 60 * 60_000);

interface RedeemedMqttDevice {
  deviceId: string;
  deviceKey: string;
  mqtt: DeviceRuntimeMqttCredential;
}

interface ConnectedFleetDevice {
  deviceId: string;
  session: ConnectedDeviceTransportSession;
  assertHealthy(): void;
  sendPulse(sequence: number): Promise<void>;
  stopHeartbeat(): void;
}

async function main(): Promise<void> {
  const api = new CookieSession(apiBase, origin, apiKey);
  const connected: ConnectedFleetDevice[] = [];
  await api.login(email, password);
  const mqttProvider = await resolveMqttProvider(api);

  try {
    const redeemed = await mapBatches(
      Array.from({ length: fleetSize }, (_, index) => index),
      10,
      index => enrollDevice(api, mqttProvider, index),
    );
    for (let offset = 0; offset < redeemed.length; offset += 20) {
      const batch = redeemed.slice(offset, offset + 20);
      connected.push(...await Promise.all(
        batch.map((device, index) => connectDevice(api, device, offset + index)),
      ));
    }

    const devices = await api.request<{ devices: Array<{ id: string; status: string; transport?: string }> }>(
      "/connected-devices",
    );
    const fleetIds = new Set(connected.map(device => device.deviceId));
    const online = devices.devices.filter(device => fleetIds.has(device.id)
      && device.status === "online"
      && device.transport === "mqtt");
    assert.equal(online.length, fleetSize, "Every fleet acceptance device must be online over MQTT.");

    process.stdout.write(`${JSON.stringify({
      fleetSize,
      connected: online.length,
      heartbeatAccepted: online.length,
      durableEventsAcknowledged: connected.length,
      holdMilliseconds,
    })}\n`);
    if (holdMilliseconds > 0) await delay(holdMilliseconds);

    for (const device of connected) device.assertHealthy();
    await mapBatches(connected, 20, (device, index) => device.sendPulse(fleetSize + index + 1));
    await api.login(email, password);

    const finalDevices = await api.request<{ devices: Array<{ id: string; status: string; transport?: string }> }>(
      "/connected-devices",
    );
    const finalOnline = finalDevices.devices.filter(device => fleetIds.has(device.id)
      && device.status === "online"
      && device.transport === "mqtt");
    assert.equal(finalOnline.length, fleetSize, "Every fleet acceptance device must remain online after the hold.");

    process.stdout.write(`${JSON.stringify({
      fleetSize,
      finalOnline: finalOnline.length,
      postHoldDurableEventsAcknowledged: connected.length,
      holdMilliseconds,
    })}\n`);
  } finally {
    for (const device of connected) device.stopHeartbeat();
    await Promise.allSettled(connected.map(device => device.session.close()));
  }
}

async function enrollDevice(
  api: CookieSession,
  mqttProvider: AcceptanceMqttProvider,
  index: number,
): Promise<RedeemedMqttDevice> {
  const enrollment = await api.request<{ userCode: string }>("/connected-devices/enrollments", {
    method: "POST",
    body: JSON.stringify({
      label: `MQTT fleet acceptance ${index + 1}`,
      deviceKind: "virtual_pi",
      deviceName: `mqtt-fleet-${String(index + 1).padStart(3, "0")}`,
      runtimeKind: "local_agent",
      transport: "mqtt",
      expiresInMinutes: 15,
    }),
  });
  const material = await prepareAcceptanceMqttEnrollment(mqttProvider, enrollment.userCode);
  const redeemed = await api.request<Omit<RedeemedMqttDevice, "mqtt"> & { mqtt: DeviceRuntimeMqttCredential }>("/connected-devices/enrollments/redeem", {
    method: "POST",
    body: JSON.stringify({
      code: enrollment.userCode,
      deviceName: `mqtt-fleet-${String(index + 1).padStart(3, "0")}`,
      deviceKind: "virtual_pi",
      platform: process.platform,
      client: { kind: "local-agent", version: "mqtt-fleet-acceptance" },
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

async function connectDevice(
  api: CookieSession,
  device: RedeemedMqttDevice,
  index: number,
): Promise<ConnectedFleetDevice> {
  const sessionId = randomUUID();
  const session = await createMqttDeviceTransport({
    ...device.mqtt,
    deviceId: device.deviceId,
    sessionId,
    reconnectPeriodMs: 1_000,
    logger: { info() {}, warn() {}, error() {} },
  }).connect();
  const registration = deferred<void>();
  const eventAcknowledgments = new Map<string, ReturnType<typeof deferred<void>>>();
  let heartbeatSequence = 0;
  let heartbeatFailure: Error | undefined;

  session.lifecycle.onRegistered(payload => {
    if (payload.deviceId === device.deviceId) registration.resolve();
  });
  session.lifecycle.onProtocolError(message => registration.reject(new Error(message)));
  session.events.onAcknowledgment(acknowledgment => {
    const pending = eventAcknowledgments.get(acknowledgment.sourceEventId);
    if (!pending) return;
    eventAcknowledgments.delete(acknowledgment.sourceEventId);
    if (acknowledgment.status === "accepted" || acknowledgment.status === "duplicate") {
      pending.resolve();
    } else {
      pending.reject(new Error(`Fleet event was ${acknowledgment.status}.`));
    }
  });

  await session.lifecycle.sendHello({
    sessionId,
    deviceId: device.deviceId,
    deviceName: `mqtt-fleet-${String(index + 1).padStart(3, "0")}`,
    deviceKind: "virtual_pi",
    identityMode: "standalone",
    transport: "mqtt",
    physicalLink: "mqtt",
    platform: process.platform,
    allowedRoots: [],
    workingDirectory: process.cwd(),
    permissions: { read: true, write: false, shell: false, gui: false },
    client: { kind: "local-agent", version: "mqtt-fleet-acceptance" },
    supportedActions: [],
    actionDescriptors: [],
    actionAvailability: [],
    supportedEvents: ["acceptance.fleet.pulse"],
    eventDescriptors: [{
      event: "acceptance.fleet.pulse",
      capability: "acceptance",
      capabilityLabel: "Fleet acceptance",
      label: "Fleet pulse",
      delivery: { mode: "durable_event", maximumAgeMs: 120_000 },
    }],
    protocol: {
      version: 1,
      features: ["device_event_ack", "command_deduplication", "artifact_transfer_v1"],
    },
    eventDeliveryHealth: { pendingCount: 1, pendingBytes: 64, overflowed: false },
  });
  await withTimeout(registration.promise, 30_000, "MQTT fleet registration timed out");
  await api.request("/connected-devices/credentials/activate-mqtt", {
    method: "POST",
    headers: { Authorization: `Bearer ${device.deviceKey}` },
    body: JSON.stringify({ sessionId }),
  }, false);
  const sendHeartbeat = async (): Promise<void> => {
    heartbeatSequence += 1;
    await session.lifecycle.sendHeartbeat({
      sessionId,
      sequence: heartbeatSequence,
      timestamp: new Date().toISOString(),
      eventDeliveryHealth: { pendingCount: 0, pendingBytes: 0, overflowed: false },
    });
  };
  const sendPulse = async (sequence: number): Promise<void> => {
    const sourceEventId = randomUUID();
    const acknowledgment = deferred<void>();
    eventAcknowledgments.set(sourceEventId, acknowledgment);
    try {
      await session.events.send({
        event: "acceptance.fleet.pulse",
        sourceEventId,
        streamKey: `fleet-${index + 1}`,
        occurredAt: new Date().toISOString(),
        severity: "info",
        deliveryMode: "durable_event",
        payload: { sequence },
      });
      await withTimeout(acknowledgment.promise, 30_000, "MQTT fleet event acknowledgment timed out");
    } finally {
      eventAcknowledgments.delete(sourceEventId);
    }
  };

  await sendHeartbeat();
  await sendPulse(index + 1);
  const heartbeatTimer = setInterval(() => {
    void sendHeartbeat().catch(error => {
      heartbeatFailure ??= error instanceof Error ? error : new Error(String(error));
    });
  }, 20_000);
  heartbeatTimer.unref();

  return {
    deviceId: device.deviceId,
    session,
    assertHealthy() {
      if (heartbeatFailure) throw heartbeatFailure;
    },
    sendPulse,
    stopHeartbeat() {
      clearInterval(heartbeatTimer);
    },
  };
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
    this.cookies.clear();
    this.csrfToken = undefined;
    const response = await this.request<{ csrfToken: string }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: loginEmail, password: loginPassword, type: "cookie", clientId: "gaia-web" }),
    }, false);
    this.csrfToken = response.csrfToken;
  }

  async request<T = unknown>(path: string, init: RequestInit = {}, includeCsrf = true): Promise<T> {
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
    const response = await fetch(`${this.endpoint}${path}`, { ...init, headers });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";", 1);
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const text = await response.text();
    const payload = text ? safeJson(text) : {};
    if (!response.ok) {
      const code = isRecord(payload) && typeof payload.code === "string" ? payload.code : "unknown";
      throw new Error(`GAIA ${method} ${path} failed with ${response.status} (${code}).`);
    }
    return payload as T;
  }
}

async function mapBatches<T, R>(items: readonly T[], batchSize: number, operation: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = items.slice(offset, offset + batchSize);
    results.push(...await Promise.all(batch.map((item, index) => operation(item, offset + index))));
  }
  return results;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(message)), milliseconds)),
  ]);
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

function boundedInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

await main();
