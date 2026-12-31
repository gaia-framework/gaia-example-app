import assert from "node:assert/strict";
import { runPathId, stripTrailingSlash } from "./acceptanceUrls.js";

const model = "example-provider/approval-demo";
const origin = process.env.GAIA_ACCEPTANCE_ORIGIN ?? "http://127.0.0.1:3100";
const apiBase = stripTrailingSlash(
  process.env.GAIA_ACCEPTANCE_API_BASE ?? "http://127.0.0.1:3101/api/v1",
);
const email = requireEnvironment("GAIA_ACCEPTANCE_EMAIL");
const password = requireEnvironment("GAIA_ACCEPTANCE_PASSWORD");
const desktopDeviceId = requireEnvironment("GAIA_ACCEPTANCE_DESKTOP_DEVICE_ID");
const privilegedDeviceId = requireEnvironment("GAIA_ACCEPTANCE_PRIVILEGED_DEVICE_ID");
const acceptanceMode = process.env.GAIA_ACCEPTANCE_MODE?.trim() || "full";

let session: CookieSession;

async function main(): Promise<void> {
  session = new CookieSession(apiBase, origin);
  await session.login(email, password);

  if (acceptanceMode === "post-revocation") {
    await verifyPostRevocationDevices();
    const scenarios = [
      await runTerminalScenario({
        name: "desktop remains available after privileged revocation",
        prompt: `linux acceptance cwd device=${desktopDeviceId}`,
        tools: ["local_agent_get_current_working_directory"],
        expectedStatus: "completed",
        expectedFailedToolCalls: 0,
      }),
      await runTerminalScenario({
        name: "revoked privileged target is unavailable",
        prompt: `linux acceptance root-read device=${privilegedDeviceId}`,
        tools: ["local_agent_read_file"],
        expectedStatus: "completed",
        expectedFailedToolCalls: 1,
      }),
    ];
    console.log(JSON.stringify({ apiBase, acceptanceMode, scenarios }, null, 2));
    return;
  }

  if (acceptanceMode !== "full") {
    throw new Error(`Unsupported GAIA_ACCEPTANCE_MODE: ${acceptanceMode}`);
  }

  await verifyDevices();

  const scenarios: ScenarioResult[] = [
    await runTerminalScenario({
      name: "explicit safe targeting",
      prompt: `linux acceptance cwd device=${desktopDeviceId}`,
      tools: ["local_agent_get_current_working_directory"],
      expectedStatus: "completed",
      expectedFailedToolCalls: 0,
    }),
    await runTerminalScenario({
      name: "ambiguous target rejection",
      prompt: "linux acceptance cwd",
      tools: ["local_agent_get_current_working_directory"],
      expectedStatus: "completed",
      expectedFailedToolCalls: 1,
    }),
    await runApprovalScenario({
      name: "rejected file mutation",
      prompt: `linux acceptance write device=${desktopDeviceId}`,
      tools: ["local_agent_write_file"],
      decision: "reject",
    }),
    await runApprovalScenario({
      name: "approved shell mutation",
      prompt: `linux acceptance shell device=${desktopDeviceId}`,
      tools: ["local_agent_execute_shell_command"],
      decision: "approve",
      expectedFailedToolCalls: 0,
    }),
    await runApprovalScenario({
      name: "mixed safe and gated batch",
      prompt: `linux acceptance parallel device=${desktopDeviceId}`,
      tools: [
        "local_agent_get_current_working_directory",
        "local_agent_execute_shell_command",
      ],
      decision: "approve",
      expectedCompletedBeforeApproval: 1,
      expectedFailedToolCalls: 0,
    }),
    await runTerminalScenario({
      name: "privileged root-only fixture",
      prompt: `linux acceptance root-read device=${privilegedDeviceId}`,
      tools: ["local_agent_read_file"],
      expectedStatus: "completed",
      expectedFailedToolCalls: 0,
    }),
    await runTerminalScenario({
      name: "desktop root-only fixture isolation",
      prompt: `linux acceptance root-read device=${desktopDeviceId}`,
      tools: ["local_agent_read_file"],
      expectedStatus: "completed",
      expectedFailedToolCalls: 1,
    }),
    await runApprovalScenario({
      name: "bounded shell timeout",
      prompt: `linux acceptance timeout device=${desktopDeviceId}`,
      tools: ["local_agent_execute_shell_command"],
      decision: "approve",
      expectedFailedToolCalls: 1,
    }),
    await runApprovalScenario({
      name: "bounded shell output",
      prompt: `linux acceptance output device=${desktopDeviceId}`,
      tools: ["local_agent_execute_shell_command"],
      decision: "approve",
      expectedFailedToolCalls: 0,
      assertToolResults: invocations => {
        const shellResult = readShellResult(invocations);
        assert.equal(shellResult.stdoutTruncated, true);
        assert.ok(
          Buffer.byteLength(shellResult.stdout, "utf8") <= 1_048_576,
          "Bounded shell output exceeded 1 MiB.",
        );
      },
    }),
    await runApprovalScenario({
      name: "sanitized shell environment",
      prompt: `linux acceptance environment device=${desktopDeviceId}`,
      tools: ["local_agent_execute_shell_command"],
      decision: "approve",
      expectedFailedToolCalls: 0,
      assertToolResults: invocations => {
        const shellResult = readShellResult(invocations);
        assert.equal(shellResult.stdout, "visible-value|missing");
        assert.equal(JSON.stringify(shellResult).includes("GAIA_ACCEPTANCE_SECRET"), false);
      },
    }),
  ];

  console.log(JSON.stringify({
    apiBase,
    deviceCount: 2,
    scenarios,
  }, null, 2));
}

async function verifyPostRevocationDevices(): Promise<void> {
  const response = await pollDevices(value => {
    const desktop = value.devices.find(device => device.id === desktopDeviceId);
    const privileged = value.devices.find(device => device.id === privilegedDeviceId);
    return desktop?.status === "online" && privileged?.status === "revoked";
  });
  const observedDeviceIds = response.devices.map(device => `${device.id}:${device.status}`).join(", ");
  const desktop = response.devices.find(device => device.id === desktopDeviceId);
  const privileged = response.devices.find(device => device.id === privilegedDeviceId);
  assertLinuxDevice(desktop, "desktop", "desktop_user", "non_root", observedDeviceIds);
  assert.ok(privileged, `Expected revoked privileged device; observed ${observedDeviceIds || "none"}.`);
  assert.equal(privileged.status, "revoked");
}

interface ScenarioInput {
  name: string;
  prompt: string;
  tools: string[];
  expectedStatus: "completed" | "failed";
  expectedFailedToolCalls?: number;
  assertToolResults?: (invocations: readonly ToolInvocationResult[]) => void;
}

interface ApprovalScenarioInput extends Omit<ScenarioInput, "expectedStatus"> {
  decision: "approve" | "reject";
  expectedCompletedBeforeApproval?: number;
}

interface ScenarioResult {
  name: string;
  status: string;
  errorCode: string | null;
  toolStatuses: string[];
}

async function verifyDevices(): Promise<void> {
  const response = await pollDevices(value => {
    const expectedIds = new Set([desktopDeviceId, privilegedDeviceId]);
    return value.devices.filter(device => (
      expectedIds.has(device.id) && device.status === "online"
    )).length === expectedIds.size;
  });
  const desktop = response.devices.find(device => device.id === desktopDeviceId);
  const privileged = response.devices.find(device => device.id === privilegedDeviceId);
  const observedDeviceIds = response.devices.map(device => `${device.id}:${device.status}`).join(", ");
  assertLinuxDevice(desktop, "desktop", "desktop_user", "non_root", observedDeviceIds);
  assertLinuxDevice(privileged, "privileged", "privileged", "root", observedDeviceIds);
}

async function pollDevices(
  predicate: (value: { devices: DeviceView[] }) => boolean,
): Promise<{ devices: DeviceView[] }> {
  const deadline = Date.now() + 15_000;
  let latest: { devices: DeviceView[] } = { devices: [] };
  while (Date.now() < deadline) {
    latest = await session.request<{ devices: DeviceView[] }>("/connected-devices");
    if (predicate(latest)) return latest;
    await delay(250);
  }
  return latest;
}

function assertLinuxDevice(
  device: DeviceView | undefined,
  instance: string,
  executionIdentity: string,
  effectiveUserClass: string,
  observedDeviceIds: string,
): void {
  assert.ok(device, `Expected connected device ${instance}; observed ${observedDeviceIds || "none"}.`);
  assert.equal(device.status, "online");
  assert.equal(device.deviceKind, "linux_agent");
  assert.equal(device.latestConnection?.metadata?.runtime?.name, "linux");
  assert.equal(device.latestConnection?.metadata?.runtime?.instance, instance);
  assert.equal(device.latestConnection?.metadata?.runtime?.executionIdentity, executionIdentity);
  assert.equal(device.latestConnection?.metadata?.runtime?.effectiveUserClass, effectiveUserClass);
}

async function runTerminalScenario(input: ScenarioInput): Promise<ScenarioResult> {
  const runId = await createRun(input.name, input.prompt, input.tools);
  const terminal = await waitForTerminal(runId);
  assert.equal(terminal.status, input.expectedStatus, `${input.name} ended as ${terminal.status}.`);
  const result = await readRunResult(runId, terminal.status);
  assertToolFailures(input.name, result.toolStatuses, input.expectedFailedToolCalls);
  input.assertToolResults?.(result.invocations);
  return {
    name: input.name,
    status: terminal.status,
    errorCode: terminal.errorCode ?? null,
    toolStatuses: result.toolStatuses,
  };
}

async function runApprovalScenario(input: ApprovalScenarioInput): Promise<ScenarioResult> {
  const runId = await createRun(input.name, input.prompt, input.tools);
  const waiting = await waitForApproval(runId, input.expectedCompletedBeforeApproval);
  if (input.expectedCompletedBeforeApproval !== undefined) {
    assert.equal(
      waiting.pendingApproval.completedToolCalls?.length ?? 0,
      input.expectedCompletedBeforeApproval,
      `${input.name} did not preserve its safe-call result before approval.`,
    );
  }

  await session.request(
    `/runs/${runId}/approvals/${runPathId(waiting.pendingApproval.approvalRequestId)}/${input.decision}`,
    { method: "POST" },
  );
  const terminal = await waitForTerminal(runId);
  assert.equal(terminal.status, "completed", `${input.name} ended as ${terminal.status}.`);
  const result = await readRunResult(runId, terminal.status);
  assertToolFailures(input.name, result.toolStatuses, input.expectedFailedToolCalls);
  input.assertToolResults?.(result.invocations);

  if (input.decision === "reject") {
    assert.ok(
      result.toolStatuses.includes("rejected"),
      `${input.name} did not preserve the rejected invocation state.`,
    );
  }

  return {
    name: input.name,
    status: terminal.status,
    errorCode: terminal.errorCode ?? null,
    toolStatuses: result.toolStatuses,
  };
}

function assertToolFailures(name: string, statuses: readonly string[], expected?: number): void {
  if (expected === undefined) return;
  assert.equal(statuses.filter(status => status === "failed").length, expected, name);
}

async function createRun(name: string, prompt: string, tools: string[]): Promise<string> {
  const conversation = await session.request<{ id: string }>("/conversations", {
    method: "POST",
    body: JSON.stringify({ title: `Linux acceptance: ${name}`, model }),
  });
  const run = await session.request<{ runId: string }>("/runs", {
    method: "POST",
    body: JSON.stringify({
      conversationId: conversation.id,
      model,
      content: [{ type: "text", text: prompt }],
      tools: tools.map(toolName => ({ name: toolName })),
      providerStreamingEnabled: false,
    }),
  });
  return runPathId(run.runId);
}

async function waitForApproval(
  runId: string,
  expectedCompletedToolCalls?: number,
): Promise<RunRecovery & { pendingApproval: PendingApproval }> {
  const recovery = await pollRecovery(runId, candidate => (
    Boolean(candidate.pendingApproval)
    && (expectedCompletedToolCalls === undefined
      || (candidate.pendingApproval?.completedToolCalls?.length ?? 0) >= expectedCompletedToolCalls)
  ));
  assert.ok(recovery.pendingApproval, `Run ${runId} never reached approval.`);
  return recovery as RunRecovery & { pendingApproval: PendingApproval };
}

async function waitForTerminal(runId: string): Promise<RunRecovery> {
  return pollRecovery(runId, candidate => (
    candidate.status === "completed"
    || candidate.status === "failed"
    || candidate.status === "cancelled"
  ));
}

async function pollRecovery(
  runId: string,
  predicate: (value: RunRecovery) => boolean,
): Promise<RunRecovery> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const recovery = await session.request<RunRecovery>(`/runs/${runId}/recovery`);
    if (predicate(recovery)) return recovery;
    await delay(200);
  }
  throw new Error(`Timed out waiting for Run ${runId}.`);
}

async function readRunResult(
  runId: string,
  status: string,
): Promise<{ toolStatuses: string[]; invocations: ToolInvocationResult[] }> {
  if (status !== "completed") return { toolStatuses: [], invocations: [] };
  const result = await session.request<RunResult>(`/runs/${runId}/result`);
  const invocations = (result.message?.content ?? [])
    .filter((item): item is ToolInvocationResult => item.type === "tool_invocation");
  return {
    invocations,
    toolStatuses: invocations.map(item => item.status ?? "unknown"),
  };
}

function readShellResult(invocations: readonly ToolInvocationResult[]): ShellExecutionResult {
  const invocation = invocations.find(item => (
    item.functionName === "local_agent_execute_shell_command" && item.status === "completed"
  ));
  assert.ok(invocation, "Expected a completed shell invocation.");
  const displayResult = invocation.displayResult;
  assert.ok(isRecord(displayResult));
  const encodedValue = displayResult.value;
  assert.equal(typeof encodedValue, "string");
  const value = safeJson(encodedValue as string);
  assert.ok(isShellExecutionResult(value), "Expected a bounded shell execution result.");
  return value;
}

function isShellExecutionResult(value: unknown): value is ShellExecutionResult {
  return isRecord(value)
    && typeof value.stdout === "string"
    && typeof value.stderr === "string"
    && typeof value.stdoutTruncated === "boolean"
    && typeof value.stderrTruncated === "boolean";
}

interface DeviceView {
  id: string;
  status: string;
  deviceKind: string;
  latestConnection?: {
    metadata?: {
      runtime?: {
        name?: string;
        instance?: string;
        executionIdentity?: string;
        effectiveUserClass?: string;
      };
    };
  };
}

interface PendingApproval {
  approvalRequestId: string;
  completedToolCalls?: unknown[];
}

interface RunRecovery {
  status: string;
  errorCode?: string | null;
  pendingApproval?: PendingApproval | null;
}

interface RunResult {
  message?: {
    content?: ToolInvocationResult[];
  } | null;
}

interface ToolInvocationResult {
  type?: string;
  functionName?: string;
  status?: string;
  displayResult?: unknown;
}

interface ShellExecutionResult {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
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
      body: JSON.stringify({
        email: loginEmail,
        password: loginPassword,
        type: "cookie",
        clientId: "gaia-web",
      }),
    }, false);
    this.csrfToken = response.csrfToken;
  }

  async request<T = unknown>(
    path: string,
    init: RequestInit = {},
    includeCsrf = true,
  ): Promise<T> {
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

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

await main();
