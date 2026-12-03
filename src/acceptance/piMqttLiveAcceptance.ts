import assert from "node:assert/strict";

const model = "example-provider/approval-demo";
// Browser-cookie CSRF is bound to the configured frontend origin, even when the
// API itself is reached directly during acceptance.
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://127.0.0.1:3200";
const apiBase = stripTrailingSlash(
  process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:3201/api/v1",
);
const email = requireEnvironment("GAIA_ACCEPTANCE_EMAIL");
const password = requireEnvironment("GAIA_ACCEPTANCE_PASSWORD");
const deviceId = process.env.GAIA_ACCEPTANCE_PI_DEVICE_ID?.trim()
  || requireEnvironment("GAIA_ACCEPTANCE_PI_MQTT_DEVICE_ID");
const expectedTransport = process.env.GAIA_ACCEPTANCE_PI_TRANSPORT?.trim()
  || "mqtt";
if (expectedTransport !== "mqtt" && expectedTransport !== "local_agent_websocket") {
  throw new Error("GAIA_ACCEPTANCE_PI_TRANSPORT must be mqtt or local_agent_websocket.");
}
const transportLabel = expectedTransport === "mqtt" ? "MQTT" : "WebSocket";

let session: CookieSession;

async function main(): Promise<void> {
  session = new CookieSession(apiBase, origin);
  await session.login(email, password);
  await verifyDeviceTransport();

  const scenarios = [
    await runTerminalScenario(`temperature over ${transportLabel}`, "temperature", ["sensor_read_temperature"]),
    await runApprovalScenario("rejected LED action", "light-on", ["lights_turn_on"], "reject"),
    await runApprovalScenario("approved LED action", "light-on", ["lights_turn_on"], "approve"),
    await runApprovalScenario(`camera artifact over ${transportLabel}`, "camera", ["camera_capture_snapshot"], "approve", true),
  ];

  const commandHistory = await session.request<{ commands: CommandHistoryItem[] }>(
    `/connected-devices/${deviceId}/commands?limit=20`,
  );
  assert.ok(
    commandHistory.commands.some(command => command.transport === expectedTransport && command.status === "succeeded"),
    `Expected a successful persisted ${transportLabel} command.`,
  );

  process.stdout.write(`${JSON.stringify({ apiBase, deviceId, scenarios }, null, 2)}\n`);
}

async function verifyDeviceTransport(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await session.request<{ devices: DeviceView[] }>("/connected-devices");
    const device = response.devices.find(candidate => candidate.id === deviceId);
    if (device?.status === "online") {
      assert.equal(device.transport, expectedTransport);
      assert.equal(device.latestConnection?.transport, expectedTransport);
      return;
    }
    await delay(250);
  }
  throw new Error(`${transportLabel} Pi device ${deviceId} did not become online.`);
}

async function runTerminalScenario(
  name: string,
  operation: string,
  tools: string[],
): Promise<ScenarioResult> {
  const runId = await createRun(name, operation, tools);
  const terminal = await waitForRecovery(runId, value => value.status === "completed" || value.status === "failed");
  assert.equal(terminal.status, "completed", `${name} ended as ${terminal.status}.`);
  const invocations = await readInvocations(runId);
  assert.equal(invocations.filter(item => item.status === "completed").length, 1, name);
  return { name, status: terminal.status, toolStatuses: invocations.map(item => item.status ?? "unknown") };
}

async function runApprovalScenario(
  name: string,
  operation: string,
  tools: string[],
  decision: "approve" | "reject",
  expectMedia = false,
): Promise<ScenarioResult> {
  const runId = await createRun(name, operation, tools);
  const waiting = await waitForRecovery(runId, value => Boolean(value.pendingApproval));
  assert.ok(waiting.pendingApproval, `${name} never reached approval.`);
  await session.request(
    `/runs/${runId}/approvals/${waiting.pendingApproval.approvalRequestId}/${decision}`,
    { method: "POST" },
  );
  const terminal = await waitForRecovery(runId, value => value.status === "completed" || value.status === "failed");
  assert.equal(terminal.status, "completed", `${name} ended as ${terminal.status}.`);
  const invocations = await readInvocations(runId);
  if (decision === "reject") {
    assert.ok(invocations.some(item => item.status === "rejected"), `${name} did not remain rejected.`);
  } else {
    assert.ok(invocations.some(item => item.status === "completed"), `${name} did not complete.`);
  }
  if (expectMedia) {
    assert.ok(
      invocations.some(item => JSON.stringify(item.displayResult ?? {}).includes("mediaId")),
      "Camera command did not return Media metadata.",
    );
  }
  return { name, status: terminal.status, toolStatuses: invocations.map(item => item.status ?? "unknown") };
}

async function createRun(name: string, operation: string, tools: string[]): Promise<string> {
  const conversation = await session.request<{ id: string }>("/conversations", {
    method: "POST",
    body: JSON.stringify({ title: `Pi MQTT acceptance: ${name}`, model }),
  });
  const run = await session.request<{ runId: string }>("/runs", {
    method: "POST",
    body: JSON.stringify({
      conversationId: conversation.id,
      model,
      content: [{ type: "text", text: `pi acceptance ${operation} device=${deviceId}` }],
      tools: tools.map(toolName => ({ name: toolName })),
      providerStreamingEnabled: false,
    }),
  });
  return run.runId;
}

async function waitForRecovery(
  runId: string,
  predicate: (value: RunRecovery) => boolean,
): Promise<RunRecovery> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const recovery = await session.request<RunRecovery>(`/runs/${runId}/recovery`);
    if (predicate(recovery)) return recovery;
    await delay(200);
  }
  throw new Error(`Timed out waiting for Run ${runId}.`);
}

async function readInvocations(runId: string): Promise<ToolInvocationResult[]> {
  const result = await session.request<RunResult>(`/runs/${runId}/result`);
  return (result.message?.content ?? [])
    .filter((item): item is ToolInvocationResult => item.type === "tool_invocation");
}

interface DeviceView {
  id: string;
  status: string;
  transport: string;
  latestConnection?: { transport?: string };
}

interface RunRecovery {
  status: string;
  pendingApproval?: { approvalRequestId: string } | null;
}

interface RunResult {
  message?: { content?: ToolInvocationResult[] } | null;
}

interface ToolInvocationResult {
  type?: string;
  status?: string;
  displayResult?: unknown;
}

interface CommandHistoryItem {
  status: string;
  transport?: string;
}

interface ScenarioResult {
  name: string;
  status: string;
  toolStatuses: string[];
}

class CookieSession {
  private readonly cookies = new Map<string, string>();
  private csrfToken?: string;

  constructor(
    private readonly endpoint: string,
    private readonly requestOrigin: string,
  ) {}

  async login(loginEmail: string, loginPassword: string): Promise<void> {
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

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

await main();
