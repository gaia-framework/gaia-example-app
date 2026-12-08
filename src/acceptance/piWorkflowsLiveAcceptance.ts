import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { VirtualPiCamera, VirtualPiHardware } from "@gaia-framework/raspberry-pi-runtime/testing";

interface Execution {
  id: string;
  version: number;
  status: string;
  reason?: string;
}

interface Command {
  id: string;
  kind: string;
  action: string;
  status: string;
  transport: string;
}

interface Step {
  nodeId: string;
  status: string;
  operationId: string;
}

const base = new URL(process.env.GAIA_WORKFLOW_PI_API ?? "http://127.0.0.1:3411/api/v1/");
if (!base.pathname.endsWith("/")) base.pathname += "/";
const trace = randomUUID();
const zone = "workflow-bench";
assert(["127.0.0.1", "localhost", "[::1]"].includes(base.hostname), "Use a disposable loopback backend");

function ownerHeaders(): Record<string, string> {
  const token = process.env.GAIA_WORKFLOW_PI_TEST_TOKEN;
  if (token) return { Authorization: "Bearer " + token };
  const cookie = process.env.GAIA_WORKFLOW_PI_TEST_COOKIE;
  const csrf = process.env.GAIA_WORKFLOW_PI_TEST_CSRF;
  assert(cookie && csrf, "Supply a disposable test owner's token or cookie and CSRF proof");
  const origin = new URL(process.env.GAIA_ACCEPTANCE_ORIGIN || base.origin).origin;
  return { Cookie: cookie, Origin: origin, "X-GAIA-Client": "gaia-web", "X-GAIA-CSRF": csrf };
}

const authorization = ownerHeaders();

async function call<T>(path: string, method = "GET", body?: unknown, key?: string, signal = AbortSignal.timeout(15_000)): Promise<T> {
  const headers: Record<string, string> = { ...authorization, "Content-Type": "application/json" };
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch(new URL(path, base), { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { code?: string };
    throw new Error([method, path.split("?")[0], response.status, detail.code].filter(Boolean).join(" "));
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

function get<T>(path: string, signal: AbortSignal) {
  return call<T>(path, "GET", undefined, undefined, signal);
}

async function until<T>(label: string, read: (signal: AbortSignal) => Promise<T | undefined>): Promise<T> {
  const deadline = AbortSignal.timeout(90_000);
  try {
    while (!deadline.aborted) {
      const result = await read(AbortSignal.any([deadline, AbortSignal.timeout(15_000)]));
      if (result !== undefined) return result;
      await sleep(400, undefined, { signal: deadline });
    }
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (!deadline.aborted || (error !== deadline.reason && cause !== deadline.reason)) throw error;
  }

  throw new Error("Timed out waiting for " + label);
}

class ObservedLight extends VirtualPiHardware {
  readonly changes: string[] = [];

  override async turnLightOn(zone: string) {
    const state = await super.turnLightOn(zone);
    if (state.on) this.changes.push(zone);
    return state;
  }
}

async function enroll() {
  const device = { deviceName: "Workflow virtual Pi", deviceKind: "raspberry_pi" };
  const enrollment = await call<{ userCode: string }>("connected-devices/enrollments", "POST", {
    ...device, label: "Workflow virtual GPIO " + trace, runtimeKind: "local_agent", transport: "local_agent_websocket", expiresInMinutes: 5,
  });
  return call<{ deviceId: string; deviceKey: string }>("connected-devices/enrollments/redeem", "POST", {
    ...device, code: enrollment.userCode, platform: "linux",
  });
}

async function waitForDiscovery(deviceId: string) {
  const device = await until("Pi action and event discovery", async signal => {
    const data = await get<{ status: string; trusted: boolean; supportedActions: string[]; supportedEvents: string[] }>("connected-devices/" + deviceId, signal);
    if (data.status !== "online") return;
    if (data.supportedActions.includes("lights_turn_on") && data.supportedEvents.includes("sensor.motion.detected")) return data;
  });
  assert.equal(device.trusted, true);
}

async function publish(deviceId: string) {
  const draft = {
    schemaVersion: 1, entry: "light",
    nodes: [
      { id: "light", kind: "device", deviceId, action: "lights_turn_on", arguments: { zone: { literal: zone } } },
      { id: "receipt", kind: "output", value: { from: "step", nodeId: "light" } },
    ],
    edges: [{ id: "success", from: "light", outcome: "success", to: "receipt" }],
  };
  const { workflow } = await call<{ workflow: { id: string; revision: number } }>("workflows", "POST", { name: "Virtual GPIO acceptance " + trace, draft });
  await call("workflows/" + workflow.id + "/versions", "POST", { revision: workflow.revision }, trace + "-publish");
  return workflow.id;
}

async function approveLight(executionId: string, hardware: ObservedLight) {
  const step = await until("device action approval", async signal => {
    const { steps } = await get<{ steps: Step[] }>("workflow-executions/" + executionId + "/steps", signal);
    return steps.find((step) => step.nodeId === "light" && step.status === "waiting");
  });
  const path = "tool-operations/" + step.operationId + "/approval";
  const { approval } = await call<{ approval: { status: string; requestHash: string } }>(path);
  assert.equal(approval.status, "pending");
  assert.equal(hardware.changes.length, 0);
  await call(path + "/decisions", "POST", { requestHash: approval.requestHash, decision: "approve" }, trace + "-approve");
}

async function checkReceipt(id: string, deviceId: string, hardware: ObservedLight) {
  const finished = await until("workflow device receipt", async signal => {
    const { execution } = await get<{ execution: Execution }>("workflow-executions/" + id, signal);
    if (["failed", "needs_attention"].includes(execution.status)) throw new Error("Device workflow " + execution.status + " " + execution.reason);
    return execution.status === "completed" ? execution : undefined;
  });
  const { commands } = await call<{ commands: Command[] }>("connected-devices/" + deviceId + "/commands?limit=20");
  const deliveries = commands.filter((item) => item.kind === "device_command");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].action, "lights_turn_on");
  assert.equal(deliveries[0].status, "succeeded");
  assert.equal(deliveries[0].transport, "local_agent_websocket");
  assert.deepEqual(hardware.changes, [zone]);
  assert.equal(finished.version, 1);
  return deliveries[0];
}

const motion = [false];
const hardware = new ObservedLight({ motionSequence: motion });
const storage = await mkdtemp(join(tmpdir(), "gaia-workflow-pi-"));
const { deviceId, deviceKey } = await enroll();
let service: Awaited<ReturnType<typeof startPiRuntime>> | undefined;
let bindingPath: string | undefined;
try {
  service = await startPiRuntime({
    backendApiUrl: base.href, deviceId, deviceKey, deviceName: "Workflow virtual Pi", hardware, camera: new VirtualPiCamera(),
    rootDir: storage, eventDeliveryStorageDirectory: join(storage, "events"), commandJournalStorageDirectory: join(storage, "commands"),
    motionPollIntervalMs: 300, temperatureEventIntervalMs: 120_000,
  });
  await waitForDiscovery(deviceId);
  const workflow = await publish(deviceId);
  const route = "workflows/" + workflow;
  const { binding } = await call<{ binding: { id: string } }>(route + "/bindings", "POST", {
    version: 1, runtimeProfile: "native", source: { kind: "device_event", id: deviceId, event: "sensor.motion.detected", streamKey: "virtual-motion" },
  }, trace + "-bind");
  bindingPath = route + "/bindings/" + binding.id;
  await sleep(1_000);
  motion.push(true);
  const list = (signal = AbortSignal.timeout(15_000)) => get<{ executions: Execution[] }>(route + "/executions", signal);
  const run = await until("motion-triggered workflow", async signal => (await list(signal)).executions[0]);
  await approveLight(run.id, hardware);
  const receipt = await checkReceipt(run.id, deviceId, hardware);
  assert.equal((await list()).executions.length, 1);
  console.log(JSON.stringify({ deviceId, workflow, execution: run.id, command: receipt.id, operations: hardware.changes.length, driver: "virtual GPIO", transport: receipt.transport }));
} finally {
  service?.stop();
  try {
    if (bindingPath) await call(bindingPath, "DELETE");
  } finally {
    await call("connected-devices/" + deviceId + "/revoke", "POST", {});
  }
}
