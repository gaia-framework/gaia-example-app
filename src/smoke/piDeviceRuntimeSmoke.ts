import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { WebSocketServer, type WebSocket } from "ws";

type SmokeAction = {
  id: string;
  action: string;
  payload?: Record<string, unknown>;
};

const smokeActionIds = {
  lightsOn: "11111111-1111-4111-8111-111111111111",
  arduinoLedOn: "22222222-2222-4222-8222-222222222222",
  temperature: "33333333-3333-4333-8333-333333333333",
  motion: "44444444-4444-4444-8444-444444444444",
  camera: "55555555-5555-4555-8555-555555555555",
  servo: "66666666-6666-4666-8666-666666666666",
} as const;

const smokeActions: SmokeAction[] = [
  { id: smokeActionIds.lightsOn, action: "lights_turn_on", payload: { zone: "bench" } },
  { id: smokeActionIds.arduinoLedOn, action: "arduino_led_set_state", payload: { on: true } },
  { id: smokeActionIds.temperature, action: "sensor_read_temperature", payload: { sensorId: "bench" } },
  { id: smokeActionIds.motion, action: "sensor_read_motion", payload: { sensorId: "pir" } },
  { id: smokeActionIds.camera, action: "camera_capture_image", payload: { width: 320, height: 240, timeoutMs: 100, reason: "smoke" } },
  { id: smokeActionIds.servo, action: "servo_set_angle", payload: { channel: 1, angle: 135 } },
];

const initialDeviceKey = "gdk_smoke1234_pi-smoke-device-secret";
const rotatedDeviceKey = "gdk_smoke5678_pi-smoke-device-rotated-secret";

function createSmokeServer() {
  let nextSession = 1;
  let activeDeviceKey = initialDeviceKey;
  function authorize(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.headers.authorization === `Bearer ${activeDeviceKey}`) return true;
    res.statusCode = 401;
    res.end();
    return false;
  }
  return http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/connected-devices/enrollments/redeem") {
      readJson(req).then(() => {
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          deviceId: "pi-smoke-device",
          keyPrefix: "gdk_smoke1234",
          deviceKey: initialDeviceKey,
          device: { id: "pi-smoke-device" },
          credential: { keyPrefix: "gdk_smoke1234" },
        }));
      }).catch(error => {
        res.statusCode = 400;
        res.end(String(error));
      });
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/connected-devices/credentials/rotate") {
      if (!authorize(req, res)) return;

      activeDeviceKey = rotatedDeviceKey;
      req.resume();
      req.on("end", () => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          deviceId: "pi-smoke-device",
          keyPrefix: "gdk_smoke5678",
          deviceKey: rotatedDeviceKey,
          credential: { keyPrefix: "gdk_smoke5678" },
        }));
      });
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/sessions/local-agent") {
      if (!authorize(req, res)) return;

      req.resume();
      req.on("end", () => {
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          sessionId: `pi-smoke-session-${nextSession++}`,
          status: "pending",
        }));
      });
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/sessions/local-agent/verify") {
      if (!authorize(req, res)) return;

      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ access_token: "pi-smoke-scoped-token" }));
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/connected-devices/media") {
      if (!authorize(req, res)) return;

      req.resume();
      req.on("end", () => {
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          mediaId: "pi-smoke-media",
          mimeType: "image/png",
          fileSize: 68,
          media: { id: "pi-smoke-media", origin: "connected_device" },
        }));
      });
      return;
    }

    res.statusCode = 404;
    res.end();
  });
}

async function main() {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "gaia-pi-device-runtime-smoke-"));
  process.env.GAIA_DEVICE_RUNTIME_CONFIG_DIR = configDir;
  const server = createSmokeServer();
  const wss = new WebSocketServer({ server, path: "/local-agent" });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected smoke server address");
  }

  const backendApiUrl = `http://127.0.0.1:${address.port}/api/v1`;
  const backendWsUrl = `ws://127.0.0.1:${address.port}/local-agent`;
  const responses = new Map<string, any>();
  const deviceEvents: any[] = [];
  const artifactTransfers = new Map<string, { contentType: string; size: number }>();
  let runtimeProcess: ChildProcess | undefined;

  const enroll = await runNodeCommand([
    "build/device-runtimes/bin/gaia-device.js",
    "enroll",
    "--runtime",
    "pi",
    "--code",
    "ABCD-2345",
    "--backend",
    backendApiUrl,
    "--device-name",
    "Smoke Workbench Raspberry Pi",
  ], {
    cwd: process.cwd(),
    env: { ...process.env, GAIA_DEVICE_RUNTIME_CONFIG_DIR: configDir },
  });
  if (enroll.exitCode !== 0) {
    throw new Error(`gaia-device enroll failed: ${enroll.stderr || enroll.stdout}`);
  }
  console.log("Pi device runtime enrollment smoke step passed");
  const credentialPath = path.join(configDir, "pi", "default.json");
  const credentialJson = await fs.readFile(credentialPath, "utf8");
  if (credentialJson.includes("pi-smoke-token") || !credentialJson.includes(initialDeviceKey)) {
    throw new Error(`Smoke credential file was not written as expected: ${credentialJson}`);
  }

  const rotate = await runNodeCommand([
    "build/device-runtimes/bin/gaia-device.js",
    "rotate",
    "--runtime",
    "pi",
  ], {
    cwd: process.cwd(),
    env: { ...process.env, GAIA_DEVICE_RUNTIME_CONFIG_DIR: configDir },
  });
  if (rotate.exitCode !== 0) {
    throw new Error(`gaia-device rotate failed: ${rotate.stderr || rotate.stdout}`);
  }
  if (rotate.stdout.includes(rotatedDeviceKey)) {
    throw new Error(`gaia-device rotate printed the raw device key: ${rotate.stdout}`);
  }

  const rotatedCredentialJson = await fs.readFile(credentialPath, "utf8");
  if (!rotatedCredentialJson.includes(rotatedDeviceKey) || rotatedCredentialJson.includes(initialDeviceKey)) {
    throw new Error(`Smoke credential file was not rotated as expected: ${rotatedCredentialJson}`);
  }

  const oldKeyResponse = await fetch(`${backendApiUrl}/sessions/local-agent`, {
    method: "POST",
    headers: { authorization: `Bearer ${initialDeviceKey}` },
  });
  if (oldKeyResponse.status !== 401) {
    throw new Error(`Old device key should be rejected after rotation, got HTTP ${oldKeyResponse.status}`);
  }
  console.log("Pi device runtime credential rotation smoke step passed");

  function receivedAllEvents() {
    return responses.size === smokeActions.length && hasMotionEvents(deviceEvents) && hasCameraSnapshotEvent(deviceEvents);
  }
  let helloPayload: any;
  const done = withTimeout(new Promise<void>((resolve, reject) => {
    wss.once("connection", (socket) => {
      socket.on("message", (message, isBinary) => {
        if (isBinary) {
          const chunk = decodeSmokeArtifactChunk(Buffer.isBuffer(message) ? message : Buffer.from(message as ArrayBuffer));
          socket.send(JSON.stringify({
            type: "artifact_control",
            messageId: randomUUID(),
            sentAt: new Date().toISOString(),
            payload: {
              transferId: chunk.transferId,
              status: "chunk_ack",
              nextSequence: chunk.sequence + 1,
              receivedBytes: chunk.offset + chunk.byteLength,
            },
          }));
          return;
        }
        const parsed = JSON.parse(message.toString());
        if (parsed.type === "local_agent_hello") {
          helloPayload = parsed.payload;
          socket.send(JSON.stringify({
            type: "local_agent_device_registered",
            payload: {
              deviceId: "pi-smoke-device",
              protocol: {
                version: 1,
                eventAcknowledgments: true,
                features: ["device_event_ack", "command_deduplication", "artifact_transfer_v1"],
                artifactChunkBytes: 32_768,
              },
            },
          }));

          scheduleActions(socket);
          return;
        }

        if (parsed.type === "artifact_start") {
          artifactTransfers.set(parsed.payload.transferId, {
            contentType: parsed.payload.contentType,
            size: parsed.payload.size,
          });
          socket.send(JSON.stringify({
            type: "artifact_control",
            messageId: randomUUID(),
            sentAt: new Date().toISOString(),
            payload: {
              transferId: parsed.payload.transferId,
              status: "accept",
              nextSequence: 0,
              receivedBytes: 0,
            },
          }));
          return;
        }

        if (parsed.type === "artifact_complete") {
          const transfer = artifactTransfers.get(parsed.payload.transferId);
          if (!transfer) throw new Error("Smoke artifact completion did not match a transfer");
          socket.send(JSON.stringify({
            type: "artifact_control",
            messageId: randomUUID(),
            sentAt: new Date().toISOString(),
            payload: {
              transferId: parsed.payload.transferId,
              status: "committed",
              mediaId: "pi-smoke-media",
              contentType: transfer.contentType,
              size: transfer.size,
            },
          }));
          return;
        }

        if (parsed.type === "device_event") {
          deviceEvents.push(parsed);
          if (typeof parsed.sourceEventId === "string") {
            socket.send(JSON.stringify({
              type: "device_event_ack",
              payload: { sourceEventId: parsed.sourceEventId, status: "accepted" },
            }));
          }
          if (receivedAllEvents()) {
            resolve();
          }
          return;
        }

        if (parsed.type === "local_agent_heartbeat" || typeof parsed.id !== "string") {
          return;
        }

        responses.set(parsed.id, parsed);
        if (receivedAllEvents()) {
          resolve();
        }
      });
      socket.on("error", reject);
    });
  }), 5_000, () => `Timed out waiting for Pi device runtime smoke responses. hello=${JSON.stringify(helloPayload)}, responses=${JSON.stringify([...responses.values()])}, events=${JSON.stringify(deviceEvents)}`);

  runtimeProcess = spawn(process.execPath, [
    "build/device-runtimes/bin/gaia-device.js",
    "start",
    "--runtime",
    "pi",
    "--backend-ws",
    backendWsUrl,
    "--device-name",
    "Smoke Workbench Raspberry Pi",
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GAIA_DEVICE_RUNTIME_CONFIG_DIR: configDir,
      GAIA_PI_HARDWARE: "virtual",
      GAIA_PI_TEMPERATURE_EVENT_INTERVAL_MS: "250",
      GAIA_PI_MOTION_POLL_INTERVAL_MS: "50",
      GAIA_PI_VIRTUAL_MOTION_SEQUENCE: "clear,clear,clear,motion,motion,motion,clear,clear",
      GAIA_PI_MOTION_LIGHT_ENABLED: "true",
      GAIA_PI_MOTION_LIGHT_ZONE: "motion",
      GAIA_PI_MOTION_LIGHT_OFF_DELAY_MS: "25",
      GAIA_PI_CAMERA_ENABLED: "true",
      GAIA_PI_CAMERA_UPLOAD_ENABLED: "true",
      GAIA_PI_MOTION_CAMERA_ENABLED: "true",
      GAIA_PI_MOTION_CAMERA_COOLDOWN_MS: "25",
      GAIA_PI_ARDUINO_ENABLED: "true",
      GAIA_PI_ARDUINO_SERIAL_PORT: "FAKE",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let runtimeStdout = "";
  let runtimeStderr = "";
  runtimeProcess.stdout?.on("data", chunk => { runtimeStdout += chunk.toString(); });
  runtimeProcess.stderr?.on("data", chunk => { runtimeStderr += chunk.toString(); });
  runtimeProcess.once("exit", code => {
    if (code !== 0 && responses.size < smokeActions.length) {
      console.error(`Pi device runtime exited early (${code}). stdout=${runtimeStdout} stderr=${runtimeStderr}`);
    }
  });

  await done;
  await new Promise(resolve => setTimeout(resolve, 100));
  console.log("Pi device runtime action smoke step passed");

  verifyHello(helloPayload);
  verifyDeviceEvents(deviceEvents);
  if (!runtimeStdout.includes("motion detected, light on") || !runtimeStdout.includes("motion cleared, light off scheduled in 25ms")) {
    throw new Error(`Pi device runtime did not run the motion-light automation. stdout=${runtimeStdout} stderr=${runtimeStderr}`);
  }

  assertSuccess(smokeActionIds.lightsOn, responses, (payload) => payload.zone === "bench" && payload.on === true);
  assertSuccess(smokeActionIds.arduinoLedOn, responses, (payload) => payload.on === true && payload.source === "fake-arduino-led");
  assertSuccess(smokeActionIds.temperature, responses, (payload) => payload.sensorId === "bench" && payload.celsius === 22.4);
  assertSuccess(smokeActionIds.motion, responses, (payload) => payload.sensorId === "pir" && typeof payload.motion === "boolean");
  assertSuccess(smokeActionIds.camera, responses, (payload) => payload.mediaId === "pi-smoke-media" && payload.uploaded === true);
  assertSuccess(smokeActionIds.servo, responses, (payload) => payload.channel === 1 && payload.angle === 135);

  runtimeProcess.kill("SIGTERM");
  for (const client of wss.clients) client.terminate();
  wss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  console.log("Pi device runtime smoke test passed");
}

function scheduleActions(socket: WebSocket) {
  smokeActions.forEach((action, index) => {
    setTimeout(() => socket.send(JSON.stringify(action)), 25 * (index + 1));
  });
}

function verifyHello(helloPayload: any) {
  if (!helloPayload?.supportedActions?.includes("lights_turn_on")
    || !helloPayload?.supportedActions?.includes("sensor_read_temperature")
    || !helloPayload?.supportedActions?.includes("sensor_read_motion")
    || !helloPayload?.supportedActions?.includes("camera_capture_image")
    || !helloPayload?.supportedActions?.includes("arduino_led_set_state")) {
    throw new Error(`Pi device runtime hello did not advertise expected supportedActions: ${JSON.stringify(helloPayload)}`);
  }
  if (helloPayload?.identityMode !== "standalone"
    || helloPayload?.transport !== "local_agent_websocket"
    || helloPayload?.physicalLink !== "websocket") {
    throw new Error(`Pi device runtime hello did not advertise expected identity metadata: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.components?.some((component: any) =>
    component.id === "arduino-uno-usb-0"
    && component.type === "arduino"
    && component.role === "io-coprocessor"
    && component.connection === "usb-serial"
    && component.status === "online"
  )) {
    throw new Error(`Pi device runtime hello did not advertise the Arduino component: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "lights_turn_on"
    && descriptor.capability === "lights"
    && descriptor.kind === "actuator"
  )) {
    throw new Error(`Pi device runtime hello did not advertise expected actionDescriptors: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "sensor_read_temperature"
    && descriptor.capability === "temperature"
    && descriptor.kind === "sensor"
  )) {
    throw new Error(`Pi device runtime hello did not advertise sensor actionDescriptors: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "sensor_read_motion"
    && descriptor.capability === "motion"
    && descriptor.kind === "sensor"
  )) {
    throw new Error(`Pi device runtime hello did not advertise motion actionDescriptors: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "lights_set_brightness"
    && descriptor.parameters?.some((parameter: any) =>
      parameter.name === "brightness"
      && parameter.type === "integer"
      && parameter.min === 0
      && parameter.max === 100
    )
  )) {
    throw new Error(`Pi device runtime hello did not advertise brightness parameters: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "servo_set_angle"
    && descriptor.parameters?.some((parameter: any) =>
      parameter.name === "angle"
      && parameter.type === "integer"
      && parameter.min === 0
      && parameter.max === 180
    )
  )) {
    throw new Error(`Pi device runtime hello did not advertise servo parameters: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "camera_capture_image"
    && descriptor.capability === "camera"
    && descriptor.parameters?.some((parameter: any) => parameter.name === "width" && parameter.type === "integer")
  )) {
    throw new Error(`Pi device runtime hello did not advertise camera parameters: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "arduino_led_set_state"
    && descriptor.capability === "arduino"
    && descriptor.kind === "actuator"
    && descriptor.parameters?.some((parameter: any) => parameter.name === "on" && parameter.type === "boolean")
  )) {
    throw new Error(`Pi device runtime hello did not advertise Arduino-backed action parameters: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.supportedEvents?.includes("sensor.temperature.reading")) {
    throw new Error(`Pi device runtime hello did not advertise supportedEvents: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.supportedEvents?.includes("sensor.motion.detected") || !helloPayload?.supportedEvents?.includes("sensor.motion.cleared")) {
    throw new Error(`Pi device runtime hello did not advertise motion supportedEvents: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.supportedEvents?.includes("sensor.camera.snapshot") || !helloPayload?.supportedEvents?.includes("sensor.camera.error")) {
    throw new Error(`Pi device runtime hello did not advertise camera supportedEvents: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.eventDescriptors?.some((descriptor: any) =>
    descriptor.event === "sensor.temperature.reading"
    && descriptor.capability === "temperature"
  )) {
    throw new Error(`Pi device runtime hello did not advertise eventDescriptors: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.eventDescriptors?.some((descriptor: any) =>
    descriptor.event === "sensor.motion.detected"
    && descriptor.capability === "motion"
  )) {
    throw new Error(`Pi device runtime hello did not advertise motion eventDescriptors: ${JSON.stringify(helloPayload)}`);
  }
}

function verifyDeviceEvents(deviceEvents: any[]) {
  if (!deviceEvents.some(event =>
    event.event === "sensor.temperature.reading"
    && event.payload?.celsius === 22.4
    && event.severity === "info"
  )) {
    throw new Error(`Pi device runtime did not emit the expected temperature event: ${JSON.stringify(deviceEvents)}`);
  }
  if (!hasMotionEvents(deviceEvents)) {
    throw new Error(`Pi device runtime did not emit the expected motion events: ${JSON.stringify(deviceEvents)}`);
  }
  if (!deviceEvents.some(event =>
    event.event === "sensor.camera.snapshot"
    && event.payload?.reason === "motion"
    && event.payload?.uploaded === false
  )) {
    throw new Error(`Pi device runtime did not emit the expected camera snapshot event: ${JSON.stringify(deviceEvents)}`);
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
  }
  return body ? JSON.parse(body) : {};
}

function decodeSmokeArtifactChunk(bytes: Buffer): {
  transferId: string;
  sequence: number;
  offset: number;
  byteLength: number;
} {
  const fixedHeaderBytes = 54;
  if (bytes.length < fixedHeaderBytes + 1
    || bytes.subarray(0, 4).toString("ascii") !== "GAIA"
    || bytes.readUInt8(4) !== 1) {
    throw new Error("Smoke artifact chunk has an invalid header");
  }
  const transferIdLength = bytes.readUInt8(5);
  const sequence = bytes.readUInt32BE(6);
  const offset = Number(bytes.readBigUInt64BE(10));
  const byteLength = bytes.readUInt32BE(18);
  if (fixedHeaderBytes + transferIdLength + byteLength !== bytes.length) {
    throw new Error("Smoke artifact chunk length is invalid");
  }
  return {
    transferId: bytes.subarray(fixedHeaderBytes, fixedHeaderBytes + transferIdLength).toString("utf8"),
    sequence,
    offset,
    byteLength,
  };
}

async function runNodeCommand(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", exitCode => resolve({ exitCode, stdout, stderr }));
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message())), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function assertSuccess(id: string, responses: Map<string, any>, predicate: (payload: any) => boolean): void {
  const response = responses.get(id);
  if (response?.success !== true || !predicate(response.payload)) {
    throw new Error(`Smoke action ${id} failed: ${JSON.stringify(response)}`);
  }
}

function hasMotionEvents(events: any[]): boolean {
  return events.some(event => event.event === "sensor.motion.detected" && event.payload?.motion === true)
    && events.some(event => event.event === "sensor.motion.cleared" && event.payload?.motion === false);
}

function hasCameraSnapshotEvent(events: any[]): boolean {
  return events.some(event =>
    event.event === "sensor.camera.snapshot"
    && event.payload?.reason === "motion"
    && event.payload?.uploaded === false
  );
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
