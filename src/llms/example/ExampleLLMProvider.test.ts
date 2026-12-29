import assert from "node:assert/strict";
import test from "node:test";
import type {
  ApprovalAwareToolCallCoordinator,
  ApprovalRequiredEvent,
  ApprovalToolCallEvent,
  LLMExecutionEvent,
  LLMResponseOptions,
  ProviderToolCallBatch,
  ProviderToolCallResume,
  RunApprovalCheckpoint,
} from "@gaia-framework/backend-core";
import {
  EXAMPLE_PROVIDER_MODEL,
  ExampleLLMProvider,
  exampleProviderContinuationCodec,
  type ExampleProviderContinuation,
} from "./ExampleLLMProvider.js";

class FakeCoordinator implements ApprovalAwareToolCallCoordinator<ExampleProviderContinuation> {
  readonly executeInputs: ProviderToolCallBatch<ExampleProviderContinuation>[] = [];
  readonly resumeInputs: ProviderToolCallResume[] = [];

  constructor(
    private readonly executeEvents: readonly ApprovalToolCallEvent<ExampleProviderContinuation>[],
    private readonly resumeEvents: readonly ApprovalToolCallEvent<ExampleProviderContinuation>[] = [],
    private readonly executeError?: Error,
  ) {}

  async *execute(
    input: ProviderToolCallBatch<ExampleProviderContinuation>,
  ): AsyncIterable<ApprovalToolCallEvent<ExampleProviderContinuation>> {
    this.executeInputs.push(input);
    if (this.executeError) throw this.executeError;
    yield* this.executeEvents;
  }

  async *resume(
    input: ProviderToolCallResume,
  ): AsyncIterable<ApprovalToolCallEvent<ExampleProviderContinuation>> {
    this.resumeInputs.push(input);
    yield* this.resumeEvents;
  }
}

const continuation: ExampleProviderContinuation = {
  turnId: "example-turn-run-1",
  preToolDisplay: {
    contentItemId: "example_provider_pre_tool_text",
    text: "I will prepare a deterministic message and ask before sending it.",
  },
};

type ExecutionSession = NonNullable<NonNullable<LLMResponseOptions["toolExecutionContext"]>["executionSession"]>;

function recordingSession(calls: string[]): ExecutionSession {
  const expectedBinding = {
    provider: "external:example-provider", model: EXAMPLE_PROVIDER_MODEL, codecVersion: 1,
  };
  return {
    authority: { runId: "run-1", ownerId: "worker-1" },
    toolRoundBudget: { consume: () => calls.push("consume") } as unknown as ExecutionSession["toolRoundBudget"],
    prepareExternalTurn: async (_binding, messages) => messages,
    getPreparedInput: () => [],
    async prepareRequest(binding, input, adapter) {
      assert.ok(adapter);
      assert.equal(await adapter.countTokens(input), Buffer.byteLength("approval demo"));
      assert.ok(adapter.contextWindowTokens! > adapter.reservedOutputTokens);
      await assert.rejects(adapter.compact(input, 1), /indivisible/);
      assert.deepEqual(binding, expectedBinding);
      assert.deepEqual(input, ["approval demo"]);
      calls.push("prepare");
      return [...input];
    },
    async assertBinding(binding) {
      assert.deepEqual(binding, expectedBinding);
      calls.push("verify");
    },
  };
}

test("prepares its native input only for a new batch and resumes the original checkpoint", async () => {
  const calls: string[] = [];
  const event = { kind: "approval_required", event: approvalRequiredEvent() } as const;
  const coordinator = new FakeCoordinator([event], [event]);
  const provider = new ExampleLLMProvider(coordinator);
  const options = optionsFor("approval demo", { tools: [{ name: "approval_required_send_demo_message" }] });
  options.toolExecutionContext = { ...options.toolExecutionContext!, executionSession: recordingSession(calls) };

  await collect(provider.getResponseEvents(options));
  assert.deepEqual(calls, ["prepare"]);
  await collect(provider.getResponseEvents({ ...options, approvalResumeCheckpoint: checkpointFixture() }));
  assert.deepEqual(calls, ["prepare"]);
  assert.equal(coordinator.executeInputs.length, 1);
  assert.equal(coordinator.resumeInputs.length, 1);
  assert.equal(coordinator.resumeInputs[0]?.context, options.toolExecutionContext);
});

test("continuation codec clones valid state and rejects malformed or extended envelopes", () => {
  const encoded = exampleProviderContinuationCodec.encode(continuation);
  assert.deepEqual(encoded, [continuation]);
  assert.notEqual(encoded[0], continuation);
  assert.notEqual((encoded[0] as { preToolDisplay: unknown }).preToolDisplay, continuation.preToolDisplay);
  assert.deepEqual(exampleProviderContinuationCodec.decode(encoded), continuation);
  const { turnId, preToolDisplay } = continuation;
  assert.deepEqual(exampleProviderContinuationCodec.decode([{
    preToolDisplay: { text: preToolDisplay.text, contentItemId: preToolDisplay.contentItemId },
    turnId,
  }]), continuation);
  assert.throws(() => exampleProviderContinuationCodec.decode([{
    turnId,
    preToolDisplay: { ...preToolDisplay, extra: true },
  }]), /continuation is invalid/);

  assert.throws(() => exampleProviderContinuationCodec.decode([]), /continuation is invalid/);
  assert.throws(() => exampleProviderContinuationCodec.decode([{
    ...continuation,
    secret: "must-not-be-accepted",
  }]), /continuation is invalid/);
  assert.throws(() => exampleProviderContinuationCodec.decode([{
    turnId: "turn",
    preToolDisplay: { contentItemId: "item", text: "" },
  }]), /continuation is invalid/);
});

test("provider exposes only the deterministic approval demo model", async () => {
  const provider = new ExampleLLMProvider(new FakeCoordinator([]));
  assert.deepEqual(await provider.getModels(), [{
    id: EXAMPLE_PROVIDER_MODEL,
    providerModel: "approval-demo",
    displayName: "Approval Demo Provider",
    provider: "example-provider",
    type: "llm",
    supportsTools: true,
  }]);
  assert.equal(await provider.isValidModel(EXAMPLE_PROVIDER_MODEL), true);
  assert.equal(await provider.isValidModel("example-provider/llama3-8b-8192"), false);
  await assert.rejects(
    collect(provider.getResponseEvents(optionsFor("hello", { model: "example-provider/unknown" }))),
    /model is unsupported/,
  );
});

test("ordinary text has streaming and buffered terminal parity", async () => {
  const provider = new ExampleLLMProvider(new FakeCoordinator([]));
  const buffered = await collect(provider.getResponseEvents(optionsFor("hello")));
  const streamed = await collect(provider.getResponseStream!(optionsFor("hello")));

  assert.equal(buffered.some(event => event.event === "message.delta"), false);
  assert.deepEqual(eventTypes(buffered), ["message.completed"]);
  assert.deepEqual(eventTypes(streamed), ["message.delta", "message.completed"]);
  assert.deepEqual(terminalMessage(buffered), terminalMessage(streamed));
  assert.equal(terminalText(buffered), "Example provider received: hello");
});

test("approval prompt delegates the exact gated call and parks on coordinator approval", async () => {
  const approval = approvalRequiredEvent();
  const coordinator = new FakeCoordinator([
    toolInvocationEvent("started"),
    { kind: "approval_required", event: approval },
  ]);
  const provider = new ExampleLLMProvider(coordinator);
  const options = optionsFor("Please run the approval demo", {
    tools: [{ name: "approval_required_send_demo_message" }],
  });
  const originalMessages = structuredClone(options.messages);
  const events = await collect(provider.getResponseStream!(options));

  assert.deepEqual(eventTypes(events), [
    "message.delta",
    "message.intermediate.completed",
    "tool_call",
    "message.tool_invocation.updated",
    "approval.required",
  ]);
  assert.equal(coordinator.executeInputs.length, 1);
  assert.equal(coordinator.resumeInputs.length, 0);
  assert.deepEqual(coordinator.executeInputs[0]?.calls, [{
    providerCallId: "example-gated-message",
    toolName: "approval_required_send_demo_message",
    arguments: {
      recipient: "demo@example.test",
      body: "Hello from the approval-aware example provider.",
    },
  }]);
  assert.deepEqual(coordinator.executeInputs[0]?.selectedTools, [{
    name: "approval_required_send_demo_message",
  }]);
  assert.deepEqual(options.messages, originalMessages);
  assert.equal(events.at(-1)?.event, "approval.required");
});

test("parallel prompt preserves provider order for safe and gated calls", async () => {
  const coordinator = new FakeCoordinator([{
    kind: "approval_required",
    event: approvalRequiredEvent(),
  }]);
  const provider = new ExampleLLMProvider(coordinator);
  await collect(provider.getResponseEvents(optionsFor("parallel approval demo", {
    tools: [
      { name: "get_jokes" },
      { name: "approval_required_send_demo_message" },
    ],
  })));

  assert.deepEqual(coordinator.executeInputs[0]?.calls, [{
    providerCallId: "example-safe-joke",
    toolName: "get_jokes",
    arguments: {},
  }, {
    providerCallId: "example-gated-message",
    toolName: "approval_required_send_demo_message",
    arguments: {
      recipient: "demo@example.test",
      body: "Hello from the approval-aware example provider.",
    },
  }]);
});

test("Linux acceptance prompts expose fixed calls with an optional validated device target", async () => {
  const coordinator = new FakeCoordinator([{
    kind: "approval_required",
    event: approvalRequiredEvent(),
  }]);
  const provider = new ExampleLLMProvider(coordinator);
  const deviceId = "e256d0e3-b7ca-4115-b575-9097353f8e92";

  await collect(provider.getResponseEvents(optionsFor(
    `linux acceptance shell device=${deviceId}`,
    { tools: [{ name: "local_agent_execute_shell_command" }] },
  )));

  assert.deepEqual(coordinator.executeInputs[0]?.calls, [{
    providerCallId: "linux-shell",
    toolName: "local_agent_execute_shell_command",
    arguments: {
      command: "printf 'approved-once\\n' >> approval-shell.log",
      deviceId,
    },
  }]);
});

test("Pi acceptance prompts expose deterministic transport-neutral device calls", async () => {
  const coordinator = new FakeCoordinator([{
    kind: "approval_required",
    event: approvalRequiredEvent(),
  }]);
  const provider = new ExampleLLMProvider(coordinator);
  const deviceId = "e256d0e3-b7ca-4115-b575-9097353f8e92";

  await collect(provider.getResponseEvents(optionsFor(
    `pi acceptance light-on device=${deviceId}`,
    { tools: [{ name: "lights_turn_on" }] },
  )));

  assert.deepEqual(coordinator.executeInputs[0]?.calls, [{
    providerCallId: "pi-light-on",
    toolName: "lights_turn_on",
    arguments: {
      deviceId,
      zone: "mqtt-acceptance",
    },
  }]);
});

test("malformed Pi acceptance prompts never reach the tool coordinator", async () => {
  const coordinator = new FakeCoordinator([]);
  const provider = new ExampleLLMProvider(coordinator);
  const events = await collect(provider.getResponseEvents(optionsFor(
    "pi acceptance temperature device=not-a-device",
  )));

  assert.equal(coordinator.executeInputs.length, 0);
  assert.equal(terminalText(events), (
    "Use: pi acceptance <camera|light-off|light-on|motion|temperature> device=<uuid>."
  ));
});

test("Linux acceptance mixed batches preserve safe-before-gated ordering", async () => {
  const coordinator = new FakeCoordinator([{
    kind: "approval_required",
    event: approvalRequiredEvent(),
  }]);
  const provider = new ExampleLLMProvider(coordinator);

  await collect(provider.getResponseEvents(optionsFor("linux acceptance parallel", {
    tools: [
      { name: "local_agent_get_current_working_directory" },
      { name: "local_agent_execute_shell_command" },
    ],
  })));

  assert.deepEqual(coordinator.executeInputs[0]?.calls, [{
    providerCallId: "linux-parallel-cwd",
    toolName: "local_agent_get_current_working_directory",
    arguments: {},
  }, {
    providerCallId: "linux-parallel-shell",
    toolName: "local_agent_execute_shell_command",
    arguments: {
      command: "printf 'parallel-approved-once\\n' >> approval-parallel.log",
    },
  }]);
});

test("malformed Linux acceptance prompts never reach the tool coordinator", async () => {
  const coordinator = new FakeCoordinator([]);
  const provider = new ExampleLLMProvider(coordinator);
  const validId = "af6d0e42-d55a-4b6e-8294-469cbe625fba";
  for (const target of [
    "",
    "not-a-device",
    validId.replace("-4b6e-", "-6b6e-"),
    validId.replace("-8294-", "-7294-"),
    `${validId} device=${validId}`,
  ]) {
    const events = await collect(provider.getResponseEvents(optionsFor(
      `linux acceptance shell device=${target}`,
      { tools: [{ name: "local_agent_execute_shell_command" }] },
    )));

    assert.equal(coordinator.executeInputs.length, 0);
    assert.equal(terminalText(events), (
      "Use: linux acceptance <cwd|environment|output|parallel|root-read|shell|timeout|write> [device=<uuid>]."
    ));
  }
});

test("missing deterministic demo tools return an actionable terminal response before execution", async () => {
  const coordinator = new FakeCoordinator([]);
  const provider = new ExampleLLMProvider(coordinator);
  const events = await collect(provider.getResponseStream!(optionsFor("parallel approval demo", {
    tools: [{ name: "approval_required_send_demo_message" }],
  })));

  assert.deepEqual(eventTypes(events), ["message.delta", "message.completed"]);
  assert.equal(
    terminalText(events),
    "Enable the following tool functions before running this demo: get_jokes.",
  );
  assert.equal(coordinator.executeInputs.length, 0);
  assert.equal(events.some(event => event.event === "tool_call"), false);
});

test("resume uses only the checkpoint and preserves intermediate text and tool cards", async () => {
  const completedInvocation = toolInvocationEvent("completed");
  const coordinator = new FakeCoordinator([], [
    completedInvocation,
    {
      kind: "completed",
      continuation,
      outcomes: [{
        providerCallId: "example-gated-message",
        status: "completed",
        output: { accepted: true },
        retryable: false,
        outcome: "completed",
      }],
    },
  ]);
  const provider = new ExampleLLMProvider(coordinator);
  const checkpoint = checkpointFixture();
  const options = optionsFor("approval demo", {
    approvalResumeCheckpoint: checkpoint,
    assistantContentPrefix: [{
      type: "intermediate_text",
      contentItemId: continuation.preToolDisplay.contentItemId,
      text: continuation.preToolDisplay.text,
    }],
  });
  const events = await collect(provider.getResponseStream!(options));
  const message = terminalMessage(events);

  assert.equal(coordinator.executeInputs.length, 0);
  assert.equal(coordinator.resumeInputs.length, 1);
  assert.equal(coordinator.resumeInputs[0]?.checkpoint, checkpoint);
  assert.deepEqual(eventTypes(events), [
    "message.tool_invocation.updated",
    "message.delta",
    "message.completed",
  ]);
  assert.equal(message.content.filter(item => item.type === "intermediate_text").length, 1);
  assert.equal(message.content.filter(item => item.type === "tool_invocation").length, 1);
  assert.equal(terminalText(events), "The example provider finished the tool batch: 1 completed.");
});

test("failed and rejected outcomes remain distinct and do not trigger another execute", async () => {
  const coordinator = new FakeCoordinator([], [{
    kind: "completed",
    continuation,
    outcomes: [{
      providerCallId: "failed",
      status: "failed",
      output: { ok: false },
      retryable: false,
      outcome: "unknown",
    }, {
      providerCallId: "rejected",
      status: "skipped",
      output: { ok: false },
      retryable: false,
      outcome: "not_executed",
    }],
  }]);
  const provider = new ExampleLLMProvider(coordinator);
  const events = await collect(provider.getResponseEvents(optionsFor("approval demo", {
    approvalResumeCheckpoint: checkpointFixture(),
  })));

  assert.equal(terminalText(events), (
    "The example provider finished the tool batch: 0 completed, 1 failed, 1 rejected or skipped."
  ));
  assert.equal(coordinator.executeInputs.length, 0);
  assert.equal(coordinator.resumeInputs.length, 1);
});

test("coordinator validation failures and cancellation propagate without fallback execution", async () => {
  const validationError = new TypeError("Selected tool is unavailable.");
  const coordinator = new FakeCoordinator([], [], validationError);
  const provider = new ExampleLLMProvider(coordinator);
  await assert.rejects(
    collect(provider.getResponseEvents(optionsFor("approval demo", {
      tools: [{ name: "approval_required_send_demo_message" }],
    }))),
    validationError,
  );
  assert.equal(coordinator.executeInputs.length, 1);

  const abortController = new AbortController();
  abortController.abort(new DOMException("Cancelled", "AbortError"));
  const cancelledCoordinator = new FakeCoordinator([]);
  const cancelledProvider = new ExampleLLMProvider(cancelledCoordinator);
  await assert.rejects(
    collect(cancelledProvider.getResponseEvents(optionsFor("approval demo", {
      abortSignal: abortController.signal,
    }))),
    error => error instanceof DOMException && error.name === "AbortError",
  );
  assert.equal(cancelledCoordinator.executeInputs.length, 0);
});

function optionsFor(
  prompt: string,
  overrides: Partial<LLMResponseOptions> = {},
): LLMResponseOptions {
  return {
    messages: [{
      role: "user",
      content: [{ type: "text", text: prompt }],
    }],
    runId: "run-1",
    model: EXAMPLE_PROVIDER_MODEL,
    tools: [{ name: "external" }],
    userId: "user-1",
    conversationId: "conversation-1",
    toolExecutionContext: {
      userId: "user-1",
      runId: "run-1",
      conversation: { id: "conversation-1" },
    },
    ...overrides,
  };
}

function toolInvocationEvent(
  status: "started" | "completed",
): ApprovalToolCallEvent<ExampleProviderContinuation> {
  return {
    kind: "tool_invocation",
    toolInvocation: {
      type: "tool_invocation",
      toolInvocationId: "invocation-1",
      contentItemId: "tool-content-1",
      toolId: "external",
      functionName: "approval_required_send_demo_message",
      status,
    },
  };
}

function approvalRequiredEvent(): ApprovalRequiredEvent {
  return {
    event: "approval.required",
    type: "approval.required",
    approvalRequestId: "approval-1",
    checkpointId: "checkpoint-1",
    summary: "Send this demonstration message",
    gatedToolCalls: [{
      providerCallId: "example-gated-message",
      toolName: "approval_required_send_demo_message",
      summary: "Send this demonstration message",
    }],
  };
}

function checkpointFixture(): RunApprovalCheckpoint {
  const now = new Date("2026-08-20T00:00:00.000Z");
  return {
    id: "checkpoint-1",
    runId: "run-1",
    approvalRequestId: "approval-1",
    provider: "external:example-provider",
    status: "approved",
    baseSnapshotRunId: "run-1",
    baseMessageCount: 1,
    continuationDelta: [],
    toolCalls: [],
    createdAt: now,
    updatedAt: now,
  };
}

async function collect(source: AsyncIterable<LLMExecutionEvent>): Promise<LLMExecutionEvent[]> {
  const events: LLMExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function eventTypes(events: readonly LLMExecutionEvent[]): Array<string | undefined> {
  return events.map(event => event.event);
}

function terminalMessage(events: readonly LLMExecutionEvent[]) {
  const event = events.find(candidate => candidate.event === "message.completed");
  assert.ok(event && "message" in event && event.message);
  return event.message;
}

function terminalText(events: readonly LLMExecutionEvent[]): string {
  const message = terminalMessage(events);
  const item = message.content.find(candidate => candidate.type === "text");
  assert.ok(item && "text" in item);
  return item.text;
}
