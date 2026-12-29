import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeviceRuntimeMqttCredential, LocalAgentService } from "@gaia-framework/local-agent";
import { DockerSyntheticWhipPublisher } from "./DockerSyntheticWhipPublisher.js";
import { startPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { VirtualPiCamera, VirtualPiHardware } from "@gaia-framework/raspberry-pi-runtime/testing";
import { prepareAcceptanceMqttEnrollment, type AcceptanceMqttProvider } from "../../../../src/acceptance/mqttAcceptanceCredentials.js";
import { stripTrailingSlash } from "../../../../src/acceptance/acceptanceUrls.js";

const apiBase = stripTrailingSlash(process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:3201/api/v1");
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://127.0.0.1:3200";
const transport = resolveTransport();

interface RedeemedDevice { deviceId: string; deviceKey: string; mqtt?: DeviceRuntimeMqttCredential }
interface SessionView { id: string; state: string; deviceId: string }
interface RecordingView { id: string; state: string; mediaId?: string | null; failureCode?: string | null }
interface AnalysisView { id: string; state: string; runId?: string | null; failureCode?: string | null }
interface ViewerGrant { websocketUrl: string; token: string; expiresAt: string }
interface MediaItem { id: string; mimeType?: string; fileSize?: number; origin?: string }

export async function runRealtimeMediaScenario(signal: AbortSignal, interruptPublisher: boolean): Promise<void> {
  signal.throwIfAborted();

  const email = requireEnvironment("GAIA_ACCEPTANCE_EMAIL");
  const password = requireEnvironment("GAIA_ACCEPTANCE_PASSWORD");
  const api = new ApiSession(apiBase, origin, signal);
  const storageRoot = await mkdtemp(path.join(tmpdir(), "gaia-realtime-media-"));
  let runtime: LocalAgentService | undefined;
  const publisher = new DockerSyntheticWhipPublisher();
  let deviceId: string | undefined;
  let sessionId: string | undefined;
  const mediaIds = new Set<string>();

  try {
    await api.login(email, password);

    const capabilities = await api.request<{ enabled: boolean; ready: boolean; visionEnabled: boolean }>("/realtime-media/capabilities");
    assert.deepEqual(capabilities, { enabled: true, ready: true, provider: "livekit", visionEnabled: true });
    const redeemed = await enrollDevice(api);
    deviceId = redeemed.deviceId;
    const registered = deferred<void>();
    runtime = await startPiRuntime({
      backendApiUrl: apiBase,
      deviceKey: redeemed.deviceKey,
      deviceId,
      deviceName: "Realtime media virtual Pi",
      transport,
      mqtt: redeemed.mqtt,
      hardware: new VirtualPiHardware(),
      camera: new VirtualPiCamera(),
      realtimeMediaSources: [publisher],
      temperatureEventIntervalMs: 60_000,
      motionPollIntervalMs: 60_000,
      eventDeliveryStorageDirectory: path.join(storageRoot, "events"),
      commandJournalStorageDirectory: transport === "mqtt" ? path.join(storageRoot, "commands") : undefined,
      artifactDeliveryStorageDirectory: path.join(storageRoot, "artifacts"),
      realtimeMediaJournalStorageDirectory: path.join(storageRoot, "realtime-media"),
      onDeviceRegistered: () => registered.resolve(),
    });
    await withTimeout(registered.promise, 30_000, "Realtime-media virtual Pi registration timed out");
    await poll(async () => await api.request<{ realtimeMediaSources?: Array<{ sourceId: string }> }>(`/connected-devices/${deviceId}`),
      value => value.realtimeMediaSources?.some(source => source.sourceId === "synthetic-camera") === true,
      30_000,
      "realtime-media source advertisement");

    const session = await api.request<SessionView>("/realtime-media/sessions", {
      method: "POST",
      body: JSON.stringify({
        deviceId,
        sourceId: "synthetic-camera",
        profileId: "h264-720p15",
        idempotencyKey: `acceptance-${crypto.randomUUID()}`,
        maximumSeconds: process.env.GAIA_ACCEPTANCE_EXPECT_RECONNECT === "true" ? 600 : 180,
      }),
    });
    sessionId = session.id;
    await poll(() => {
      publisher.checkTransport();
      return api.request<SessionView>(`/realtime-media/sessions/${session.id}`);
    }, value => value.state === "live", 60_000, "live publisher reconciliation");
    await pauseForAcceptancePhase("after_live", signal);
    if (process.env.GAIA_ACCEPTANCE_PAUSE_PHASE === "after_live") {
      if (process.env.GAIA_ACCEPTANCE_EXPECT_LEASE_EXPIRY === "true") {
        const terminalSession = await poll(
          () => api.request<SessionView>(`/realtime-media/sessions/${session.id}`),
          value => ["expired", "stopped", "failed"].includes(value.state),
          60_000,
          "terminal session after lease expiry",
        );
        assert.equal(publisher.hasActivePublisherForAcceptance(), false, "Publisher remained active after its GAIA lease expired");
        await delay(5_000);
        assert.equal(publisher.hasActivePublisherForAcceptance(), false, "Publisher restarted without a fresh GAIA lease");
        process.stdout.write(`${JSON.stringify({
          deviceId,
          sessionId,
          leaseExpiryState: terminalSession.state,
          publisherStopped: true,
          staleAutomaticRestart: false,
        }, null, 2)}\n`);
        return;
      }
      if (process.env.GAIA_ACCEPTANCE_EXPECT_RECONNECT === "true") {
        await poll(
          () => api.request<SessionView>(`/realtime-media/sessions/${session.id}`),
          value => value.state === "reconnecting",
          60_000,
          "reconnecting state after external service probe",
        );
      }
      await poll(
        () => api.request<SessionView>(`/realtime-media/sessions/${session.id}`),
        value => value.state === "live",
        90_000,
        "live publisher reconciliation after external service probe",
      );
    }

    if (interruptPublisher) {
      await publisher.interruptForAcceptance();
      await publisher.waitForStateForAcceptance("reconnecting");
      await poll(() => api.request<SessionView>(`/realtime-media/sessions/${session.id}`), value => value.state === "reconnecting", 15_000, "publisher reconnecting state");
      await poll(() => api.request<SessionView>(`/realtime-media/sessions/${session.id}`), value => value.state === "live", 45_000, "publisher recovery");
    }

    const firstViewer = await createViewerGrantWhenProviderReady(api, session.id);
    const secondViewer = await createViewerGrantWhenProviderReady(api, session.id);
    validateViewerGrants(firstViewer, secondViewer);
    await pauseForAcceptancePhase("after_viewer_grant", signal);

    let recording = await startRecordingWhenProviderReady(api, session.id);
    assert.equal(recording.state, "recording");
    await pauseForAcceptancePhase("during_recording", signal);
    await delay(5_000);
    await api.request(`/realtime-media/recordings/${recording.id}/stop`, { method: "POST" });
    let readyRecording = await poll(
      () => api.request<RecordingView>(`/realtime-media/recordings/${recording.id}`),
      value => value.state === "ready" || value.state === "failed",
      180_000,
      "recording finalization",
    );
    let recoveredTransientRecording = false;
    if (process.env.GAIA_ACCEPTANCE_RETRY_TRANSIENT_RECORDING_FAILURE === "true"
      && readyRecording.state === "failed"
      && readyRecording.failureCode === "provider_egress_failed") {
      assert.ok(!readyRecording.mediaId, "Failed provider recording unexpectedly published Media");
      await delay(5_000);
      recording = await startRecordingWhenProviderReady(api, session.id);
      await delay(5_000);
      await api.request(`/realtime-media/recordings/${recording.id}/stop`, { method: "POST" });
      readyRecording = await poll(
        () => api.request<RecordingView>(`/realtime-media/recordings/${recording.id}`),
        value => value.state === "ready" || value.state === "failed",
        180_000,
        "recording recovery after provider restart",
      );
      recoveredTransientRecording = true;
    }
    const allowInterruptedFailure = process.env.GAIA_ACCEPTANCE_ALLOW_INTERRUPTED_RECORDING_FAILURE === "true";
    if (allowInterruptedFailure && readyRecording.state === "failed") {
      assert.ok(!readyRecording.mediaId, "Failed interrupted recording unexpectedly published Media");
    } else {
      assert.equal(
        readyRecording.state,
        "ready",
        readyRecording.failureCode ?? "Recording did not finalize successfully",
      );
      assert.ok(readyRecording.mediaId, "Recording did not publish Media");
      mediaIds.add(readyRecording.mediaId!);
    }

    const snapshot = await api.request<{ mediaId: string; mimeType: string; fileSize: number; width: number; height: number }>(
      `/realtime-media/sessions/${session.id}/snapshots`,
      { method: "POST" },
    );
    assert.equal(snapshot.mimeType, "image/jpeg");
    assert.ok(snapshot.fileSize > 0 && snapshot.width > 0 && snapshot.height > 0);
    mediaIds.add(snapshot.mediaId);

    let terminalAnalysis: AnalysisView | undefined;
    if (process.env.GAIA_ACCEPTANCE_SKIP_VISION !== "true") {
      const analysis = await api.request<AnalysisView>(`/realtime-media/sessions/${session.id}/analyses`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Describe the synthetic test pattern in one sentence.", frameCount: 1, retainEvidence: false }),
      });
      terminalAnalysis = await poll(
        () => api.request<AnalysisView>(`/realtime-media/analyses/${analysis.id}`),
        value => value.state === "completed" || value.state === "failed",
        180_000,
        "bounded vision analysis",
      );
      assert.equal(terminalAnalysis.state, "completed", terminalAnalysis.failureCode ?? "Vision analysis failed");
      assert.ok(terminalAnalysis.runId, "Vision analysis did not create a GAIA Run");
    }

    const media = await api.request<{ items: MediaItem[] }>("/media?limit=100&origin=connected_device&sort=newest");
    if (readyRecording.mediaId) {
      assert.ok(media.items.some(item => item.id === readyRecording.mediaId && item.origin === "connected_device"));
    }
    assert.ok(media.items.some(item => item.id === snapshot.mediaId && item.origin === "connected_device"));

    await api.request(`/realtime-media/sessions/${session.id}/stop`, { method: "POST" });
    await poll(() => api.request<SessionView>(`/realtime-media/sessions/${session.id}`), value => value.state === "stopped", 30_000, "session stop acknowledgment");

    process.stdout.write(`${JSON.stringify({
      deviceId,
      sessionId,
      viewerGrants: 2,
      recordingState: readyRecording.state,
      recordingMediaId: readyRecording.mediaId,
      snapshotMediaId: snapshot.mediaId,
      analysisState: terminalAnalysis?.state ?? "skipped",
      analysisRunId: terminalAnalysis?.runId,
      providerReconciliation: process.env.GAIA_ACCEPTANCE_EXPECT_RECONNECT === "true",
      publisherProcessInterruption: interruptPublisher,
      recoveredTransientRecording,
    }, null, 2)}\n`);
  } finally {
    if (sessionId) await api.request(`/realtime-media/sessions/${sessionId}/stop`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    runtime?.stop();
    await delay(500);
    try {
      await publisher.cleanup();
    } finally {
      if (deviceId) {
        await api.request(`/connected-devices/${deviceId}/revoke`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
        await api.request(`/connected-devices/${deviceId}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      }
      for (const mediaId of mediaIds) await api.request(`/media/${mediaId}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      assert.equal(path.dirname(storageRoot), path.resolve(tmpdir()));
      assert(path.basename(storageRoot).startsWith("gaia-realtime-media-"));
      await rm(storageRoot, { recursive: true, force: true });
    }
  }
}

async function pauseForAcceptancePhase(phase: string, signal: AbortSignal): Promise<void> {
  if (process.env.GAIA_ACCEPTANCE_PAUSE_PHASE !== phase) return;
  const phaseDirectory = process.env.GAIA_ACCEPTANCE_PHASE_DIRECTORY;
  if (!phaseDirectory) throw new Error("GAIA_ACCEPTANCE_PHASE_DIRECTORY is required when a pause phase is configured");
  await mkdir(phaseDirectory, { recursive: true });
  const readyPath = path.join(phaseDirectory, `${phase}.ready`);
  const continuePath = path.join(phaseDirectory, `${phase}.continue`);
  await writeFile(readyPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
  await poll(
    async () => {
      signal.throwIfAborted();
      try {
        await access(continuePath);
        return true;
      } catch {
        return false;
      }
    },
    ready => ready,
    180_000,
    `${phase} acceptance continuation`,
  );
}

async function enrollDevice(api: ApiSession): Promise<RedeemedDevice> {
  const enrollment = await api.request<{ userCode: string }>("/connected-devices/enrollments", {
    method: "POST",
    body: JSON.stringify({
      label: "Realtime media virtual acceptance",
      deviceKind: "raspberry_pi",
      deviceName: "realtime-media-virtual-pi",
      runtimeKind: "local_agent",
      transport,
      expiresInMinutes: 15,
    }),
  });
  const material = transport === "mqtt"
    ? await prepareAcceptanceMqttEnrollment(resolveMqttProvider(), enrollment.userCode)
    : undefined;
  const redeemed = await api.request<RedeemedDevice>("/connected-devices/enrollments/redeem", {
    method: "POST",
    body: JSON.stringify({
      code: enrollment.userCode,
      deviceName: "realtime-media-virtual-pi",
      deviceKind: "raspberry_pi",
      platform: process.platform,
      client: { kind: "local-agent", version: "realtime-media-acceptance" },
      mqttCertificateProof: material?.certificateProof,
    }),
  }, false);
  if (transport !== "mqtt") return redeemed;
  if (!redeemed.mqtt || !material) throw new Error("MQTT enrollment did not return broker credentials");
  return { ...redeemed, mqtt: material.bindCredential(redeemed.mqtt) };
}

function resolveTransport(): "local_agent_websocket" | "mqtt" {
  const value = process.env.GAIA_ACCEPTANCE_TRANSPORT?.trim() || "local_agent_websocket";
  if (value === "local_agent_websocket" || value === "mqtt") return value;
  throw new Error("GAIA_ACCEPTANCE_TRANSPORT must be local_agent_websocket or mqtt");
}

function resolveMqttProvider(): AcceptanceMqttProvider {
  const value = process.env.GAIA_ACCEPTANCE_MQTT_PROVIDER?.trim();
  if (value === "generic" || value === "azure_event_grid") return value;
  throw new Error("GAIA_ACCEPTANCE_MQTT_PROVIDER must be generic or azure_event_grid for MQTT acceptance");
}

function validateViewerGrants(first: ViewerGrant, second: ViewerGrant): void {
  assert.match(first.websocketUrl, /^wss?:\/\//);
  assert.notEqual(first.token, second.token);
  const firstClaims = decodeJwt(first.token);
  const secondClaims = decodeJwt(second.token);
  const firstGrant = firstClaims.video as Record<string, unknown>;
  assert.equal(firstGrant.roomJoin, true);
  assert.equal(firstGrant.canSubscribe, true);
  assert.equal(firstGrant.canPublish, false);
  assert.equal(firstGrant.canPublishData, false);
  assert.equal(firstGrant.room, (secondClaims.video as Record<string, unknown>).room);
  assert.notEqual(firstClaims.sub, secondClaims.sub);
  assert.ok(Date.parse(first.expiresAt) > Date.now());
  assert.ok(Number(firstClaims.exp) - Number(firstClaims.nbf ?? firstClaims.iat) <= 180);
}

function decodeJwt(token: string): Record<string, unknown> {
  const parts = token.split(".");
  assert.equal(parts.length, 3, "Viewer grant was not a JWT");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
}

class ApiSession {
  private readonly cookies = new Map<string, string>();
  private csrfToken?: string;

  constructor(
    private readonly endpoint: string,
    private readonly requestOrigin: string,
    private readonly signal: AbortSignal,
  ) {}

  async login(loginEmail: string, loginPassword: string): Promise<void> {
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
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    if (includeCsrf && method !== "GET" && method !== "HEAD" && this.csrfToken) headers.set("X-GAIA-CSRF", this.csrfToken);
    const signal = init.signal ?? AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]);
    const response = await fetch(`${this.endpoint}${pathName}`, { ...init, headers, signal });
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(";", 1);
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const body = await response.text();
    const payload = body ? JSON.parse(body) : undefined;
    if (!response.ok) {
      const code = payload && typeof payload === "object" && "code" in payload ? String(payload.code) : "unknown";
      throw new GaiaAcceptanceApiError(method, pathName, response.status, code);
    }
    return payload as T;
  }
}

class GaiaAcceptanceApiError extends Error {
  constructor(
    readonly method: string,
    readonly pathName: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(`GAIA ${method} ${pathName} failed with ${status} (${code})`);
    this.name = "GaiaAcceptanceApiError";
  }
}

async function startRecordingWhenProviderReady(api: ApiSession, sessionId: string): Promise<RecordingView> {
  const deadline = Date.now() + 45_000;
  while (true) {
    try {
      return await api.request<RecordingView>(`/realtime-media/sessions/${sessionId}/recordings`, { method: "POST" });
    } catch (error) {
      const unavailable = error instanceof GaiaAcceptanceApiError
        && error.status === 503
        && error.code === "realtime_media_provider_unavailable";
      if (!unavailable || Date.now() >= deadline) throw error;
      await delay(1_000);
    }
  }
}

async function createViewerGrantWhenProviderReady(api: ApiSession, sessionId: string): Promise<ViewerGrant> {
  const deadline = Date.now() + 45_000;
  while (true) {
    try {
      return await api.request<ViewerGrant>(`/realtime-media/sessions/${sessionId}/viewer-grants`, { method: "POST" });
    } catch (error) {
      const retryable = error instanceof GaiaAcceptanceApiError && (
        (error.status === 409 && error.code === "realtime_media_publisher_reconnecting")
        || (error.status === 503 && error.code === "realtime_media_provider_unavailable")
      );
      if (!retryable || Date.now() >= deadline) throw error;
      await delay(1_000);
    }
  }
}

async function poll<T>(read: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    const value = await read();
    lastValue = value;
    if (predicate(value)) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}; last state: ${safeDiagnostic(lastValue)}`);
}

function safeDiagnostic(value: unknown): string {
  if (!value || typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  return JSON.stringify({
    id: typeof record.id === "string" ? record.id : undefined,
    state: typeof record.state === "string" ? record.state : undefined,
    failureCode: typeof record.failureCode === "string" ? record.failureCode : undefined,
    hasMedia: typeof record.mediaId === "string",
    hasRun: typeof record.runId === "string",
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
