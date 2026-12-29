import type {
  ApprovalAwareToolCallCoordinator,
  ApprovalRequiredEvent,
  ContentItem,
  LLMExecutionEvent,
  LLMInfo,
  LLMProvider,
  LLMResponse,
  LLMResponseOptions,
  Message,
  MessageContentInput,
  ProviderToolCall,
  ProviderToolCallOutcome,
  RunApprovalJsonValue,
  RunContextAdapter,
} from "@gaia-framework/backend-core";

export const EXAMPLE_PROVIDER_ID = "example-provider";
export const EXAMPLE_PROVIDER_MODEL = "example-provider/approval-demo";
export const APPROVAL_DEMO_PROMPT = "approval demo";
export const PARALLEL_APPROVAL_DEMO_PROMPT = "parallel approval demo";
export const LINUX_ACCEPTANCE_PROMPT_PREFIX = "linux acceptance";
export const PI_ACCEPTANCE_PROMPT_PREFIX = "pi acceptance";

const PRE_TOOL_CONTENT_ITEM_ID = "example_provider_pre_tool_text";
const FINAL_CONTENT_ITEM_ID = "example_provider_final_text";

export interface ExampleProviderContinuation {
  readonly turnId: string;
  readonly preToolDisplay: {
    readonly contentItemId: string;
    readonly text: string;
  };
}

export const exampleProviderContinuationCodec = {
  version: 1,
  encode(value: ExampleProviderContinuation): readonly RunApprovalJsonValue[] {
    validateContinuation(value);
    return [{
      turnId: value.turnId,
      preToolDisplay: {
        contentItemId: value.preToolDisplay.contentItemId,
        text: value.preToolDisplay.text,
      },
    }];
  },
  decode(values: readonly RunApprovalJsonValue[]): ExampleProviderContinuation {
    if (values.length !== 1) {
      throw new TypeError("Example provider approval continuation is invalid.");
    }
    return validateContinuation(values[0]);
  },
};

// This local command router has no vendor tokenizer. Its native input is one
// UTF-8 prompt, counted in bytes. Shortening a command could change its action.
const commandContext: RunContextAdapter<string> = {
  contextWindowTokens: 1_048_576,
  reservedOutputTokens: 0,
  async countTokens(input) {
    return input.reduce((size, prompt) => size + Buffer.byteLength(prompt, "utf8"), 0);
  },
  compact() {
    return Promise.reject(new Error("The demo command is indivisible. Shorten the prompt and try again."));
  },
};

export class ExampleLLMProvider implements LLMProvider {
  readonly id = EXAMPLE_PROVIDER_ID;

  constructor(
    private readonly toolCalls: ApprovalAwareToolCallCoordinator<ExampleProviderContinuation>,
  ) {}

  async getResponse(options: LLMResponseOptions): Promise<LLMResponse> {
    for await (const event of this.runProviderTurn(options, false)) {
      if (event.event === "approval.required") {
        return event as ApprovalRequiredEvent;
      }
      if (event.event === "message.completed" && "message" in event && event.message) {
        return event.message;
      }
    }
    throw new Error("Example provider did not produce a terminal response.");
  }

  getResponseEvents(options: LLMResponseOptions): AsyncGenerator<LLMExecutionEvent> {
    return this.runProviderTurn(options, false);
  }

  getResponseStream(options: LLMResponseOptions): AsyncGenerator<LLMExecutionEvent> {
    return this.runProviderTurn(options, true);
  }

  supportsAssistantMediaContext(): boolean {
    return false;
  }

  getModels(): Promise<LLMInfo[]> {
    return Promise.resolve([{
      id: EXAMPLE_PROVIDER_MODEL,
      providerModel: "approval-demo",
      displayName: "Approval Demo Provider",
      provider: this.id,
      type: "llm",
      supportsTools: true,
    }]);
  }

  isValidModel(model: string): Promise<boolean> {
    return Promise.resolve(model === EXAMPLE_PROVIDER_MODEL);
  }

  private async *runProviderTurn(
    options: LLMResponseOptions,
    streamText: boolean,
  ): AsyncGenerator<LLMExecutionEvent> {
    assertSupportedModel(options.model);
    throwIfAborted(options.abortSignal);

    const session = options.toolExecutionContext?.executionSession;
    const binding = {
      provider: `external:${EXAMPLE_PROVIDER_ID}` as const,
      model: options.model,
      codecVersion: exampleProviderContinuationCodec.version,
    };
    let initialRoute: Extract<RoutedPrompt, { kind: "tools" }> | null = null;
    if (!options.approvalResumeCheckpoint) {
      // This deterministic provider reads only the latest user text.
      const input = [readLastUserText(options)];
      const [prompt] = session ? await session.prepareRequest(binding, input, commandContext) : input;
      if (typeof prompt !== "string") throw new TypeError("Expected a saved example provider prompt.");
      const route = routePrompt(prompt);
      if (route.kind === "text") {
        yield* emitTerminalText(options, route.text, streamText);
        return;
      }
      initialRoute = route;
    }

    if (!options.runId || !options.toolExecutionContext) {
      throw new TypeError("Approval-aware tool execution requires a GAIA Run context.");
    }

    const initialContinuation = initialRoute
      ? createContinuation(options.runId, initialRoute.preToolText)
      : null;
    let sequence = 1;

    if (initialRoute) {
      const missingTools = getMissingSelectedTools(initialRoute.calls, options.tools ?? []);
      if (missingTools.length > 0) {
        yield* emitTerminalText(
          options,
          formatMissingToolSelection(missingTools),
          streamText,
        );
        return;
      }
    }

    const calls = initialRoute?.calls ?? [];
    if (initialContinuation) {
      sequence = yield* emitInitialToolEvents(options, initialContinuation, calls, streamText);
    }

    const source = options.approvalResumeCheckpoint
      ? this.toolCalls.resume({
          checkpoint: options.approvalResumeCheckpoint,
          model: options.model,
          selectedTools: options.tools ?? [],
          context: options.toolExecutionContext,
          abortSignal: options.abortSignal,
        })
      : this.toolCalls.execute({
          runId: options.runId,
          userId: options.userId,
          model: options.model,
          baseMessageCount: options.messages.length,
          selectedTools: options.tools ?? [],
          calls,
          continuation: requireContinuation(initialContinuation),
          context: options.toolExecutionContext,
          abortSignal: options.abortSignal,
        });

    yield* emitToolResults(options, source, streamText, sequence);
  }
}

async function* emitToolResults(
  options: LLMResponseOptions,
  source: ReturnType<ApprovalAwareToolCallCoordinator<ExampleProviderContinuation>["execute"]>,
  streamText: boolean,
  sequence: number,
): AsyncGenerator<LLMExecutionEvent> {
  const toolInvocations = new Map<string, ContentItem>();
  for await (const event of source) {
    throwIfAborted(options.abortSignal);
    if (event.kind === "tool_invocation") {
      toolInvocations.set(event.toolInvocation.toolInvocationId, event.toolInvocation);
      yield {
        event: "message.tool_invocation.updated",
        type: "message.tool_invocation.updated",
        toolInvocation: event.toolInvocation,
        sequence_number: sequence++,
      };
      continue;
    }
    if (event.kind === "approval_required") {
      yield { ...event.event, sequence_number: sequence++ };
      return;
    }

    const finalText = formatOutcomes(event.outcomes);
    if (streamText) {
      yield {
        event: "message.delta",
        type: "message.delta",
        contentItemId: FINAL_CONTENT_ITEM_ID,
        delta: finalText,
        sequence_number: sequence++,
      };
    }
    yield completedMessage(
      options,
      event.continuation,
      [...toolInvocations.values()],
      finalText,
      sequence++,
    );
    return;
  }

  throw new Error("Example provider tool coordinator ended without a terminal event.");
}

function* emitInitialToolEvents(
  options: LLMResponseOptions,
  initialContinuation: ExampleProviderContinuation,
  calls: readonly ProviderToolCall[],
  streamText: boolean,
): Generator<LLMExecutionEvent, number> {
  let sequence = 1;
  if (streamText) {
    yield {
      event: "message.delta",
      type: "message.delta",
      contentItemId: initialContinuation.preToolDisplay.contentItemId,
      delta: initialContinuation.preToolDisplay.text,
      sequence_number: sequence++,
    };
  }
  yield intermediateTextEvent(options, initialContinuation, sequence++);
  for (const call of calls) {
    yield {
      event: "tool_call",
      type: "tool_call",
      tool_name: call.toolName,
      sequence_number: sequence++,
    };
  }
  return sequence;
}

type RoutedPrompt =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "tools";
      readonly preToolText: string;
      readonly calls: readonly ProviderToolCall[];
    };

function routePrompt(prompt: string): RoutedPrompt {
  const normalized = prompt.trim().toLowerCase();
  const linuxAcceptanceRoute = routeLinuxAcceptancePrompt(normalized);
  if (linuxAcceptanceRoute) return linuxAcceptanceRoute;
  const piAcceptanceRoute = routePiAcceptancePrompt(normalized);
  if (piAcceptanceRoute) return piAcceptanceRoute;
  if (normalized.includes(PARALLEL_APPROVAL_DEMO_PROMPT)) {
    return {
      kind: "tools",
      preToolText: "I will run one safe lookup and one approval-gated demonstration action.",
      calls: [{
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
      }],
    };
  }
  if (normalized.includes(APPROVAL_DEMO_PROMPT)) {
    return {
      kind: "tools",
      preToolText: "I will prepare a deterministic message and ask before sending it.",
      calls: [{
        providerCallId: "example-gated-message",
        toolName: "approval_required_send_demo_message",
        arguments: {
          recipient: "demo@example.test",
          body: "Hello from the approval-aware example provider.",
        },
      }],
    };
  }
  return {
    kind: "text",
    text: prompt.trim()
      ? `Example provider received: ${prompt.trim()}`
      : "Example provider is ready.",
  };
}

type PiAcceptanceOperation = "camera" | "light-off" | "light-on" | "motion" | "temperature";

function routePiAcceptancePrompt(prompt: string): RoutedPrompt | null {
  if (!prompt.startsWith(PI_ACCEPTANCE_PROMPT_PREFIX)) return null;

  const match = /^pi acceptance (camera|light-off|light-on|motion|temperature) device=([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(prompt);
  if (!match) {
    return {
      kind: "text",
      text: "Use: pi acceptance <camera|light-off|light-on|motion|temperature> device=<uuid>.",
    };
  }

  const operation = match[1] as PiAcceptanceOperation;
  const deviceId = match[2];
  const routes: Record<PiAcceptanceOperation, RoutedPrompt> = {
    camera: {
      kind: "tools",
      preToolText: "I will request approval to capture one deterministic Pi camera image.",
      calls: [{
        providerCallId: "pi-camera",
        toolName: "camera_capture_snapshot",
        arguments: { deviceId },
      }],
    },
    "light-off": {
      kind: "tools",
      preToolText: "I will request approval to turn off the selected Pi light.",
      calls: [{
        providerCallId: "pi-light-off",
        toolName: "lights_turn_off",
        arguments: { deviceId, zone: "mqtt-acceptance" },
      }],
    },
    "light-on": {
      kind: "tools",
      preToolText: "I will request approval to turn on the selected Pi light.",
      calls: [{
        providerCallId: "pi-light-on",
        toolName: "lights_turn_on",
        arguments: { deviceId, zone: "mqtt-acceptance" },
      }],
    },
    motion: {
      kind: "tools",
      preToolText: "I will read the selected Pi motion sensor.",
      calls: [{
        providerCallId: "pi-motion",
        toolName: "sensor_read_motion",
        arguments: { deviceId, sensorId: "pir" },
      }],
    },
    temperature: {
      kind: "tools",
      preToolText: "I will read the selected Pi temperature sensor.",
      calls: [{
        providerCallId: "pi-temperature",
        toolName: "sensor_read_temperature",
        arguments: { deviceId, sensorId: "ambient" },
      }],
    },
  };

  return routes[operation];
}

type LinuxAcceptanceOperation =
  | "cwd"
  | "environment"
  | "output"
  | "parallel"
  | "root-read"
  | "shell"
  | "timeout"
  | "write";

const LINUX_DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function routeLinuxAcceptancePrompt(prompt: string): RoutedPrompt | null {
  if (!prompt.startsWith(LINUX_ACCEPTANCE_PROMPT_PREFIX)) return null;

  const match = /^linux acceptance (cwd|environment|output|parallel|root-read|shell|timeout|write)(?: device=(\S{36}))?$/.exec(prompt);
  if (!match || (match[2] !== undefined && !LINUX_DEVICE_ID.test(match[2]))) {
    return {
      kind: "text",
      text: "Use: linux acceptance <cwd|environment|output|parallel|root-read|shell|timeout|write> [device=<uuid>].",
    };
  }

  const operation = match[1] as LinuxAcceptanceOperation;
  const deviceId = match[2];
  const withDevice = (
    argumentsValue: { [key: string]: RunApprovalJsonValue },
  ): { [key: string]: RunApprovalJsonValue } => (
    deviceId ? { ...argumentsValue, deviceId } : argumentsValue
  );

  const call = (
    providerCallId: string,
    toolName: string,
    argumentsValue: { [key: string]: RunApprovalJsonValue },
  ): ProviderToolCall => ({
    providerCallId,
    toolName,
    arguments: withDevice(argumentsValue),
  });

  const routes: Record<LinuxAcceptanceOperation, RoutedPrompt> = {
    cwd: {
      kind: "tools",
      preToolText: "I will inspect the selected Linux agent working directory.",
      calls: [call("linux-cwd", "local_agent_get_current_working_directory", {})],
    },
    environment: {
      kind: "tools",
      preToolText: "I will verify the Linux agent's sanitized shell environment.",
      calls: [call("linux-environment", "local_agent_execute_shell_command", {
        command: "printf '%s|%s' \"${ACCEPTANCE_VISIBLE:-missing}\" \"${YARN_NPM_AUTH_TOKEN:-missing}\"",
      })],
    },
    output: {
      kind: "tools",
      preToolText: "I will verify bounded Linux agent output.",
      calls: [call("linux-output", "local_agent_execute_shell_command", {
        command: "yes X | head -c 12000",
      })],
    },
    parallel: {
      kind: "tools",
      preToolText: "I will run one safe Linux inspection and one approval-gated shell action.",
      calls: [
        call("linux-parallel-cwd", "local_agent_get_current_working_directory", {}),
        call("linux-parallel-shell", "local_agent_execute_shell_command", {
          command: String.raw`printf 'parallel-approved-once\n' >> approval-parallel.log`,
        }),
      ],
    },
    "root-read": {
      kind: "tools",
      preToolText: "I will read the root-only Linux acceptance fixture.",
      calls: [call("linux-root-read", "local_agent_read_file", { path: "root-only.txt" })],
    },
    shell: {
      kind: "tools",
      preToolText: "I will request approval for one deterministic Linux shell action.",
      calls: [call("linux-shell", "local_agent_execute_shell_command", {
        command: String.raw`printf 'approved-once\n' >> approval-shell.log`,
      })],
    },
    timeout: {
      kind: "tools",
      preToolText: "I will verify Linux shell timeout and process-group cleanup.",
      calls: [call("linux-timeout", "local_agent_execute_shell_command", { command: "sleep 5" })],
    },
    write: {
      kind: "tools",
      preToolText: "I will request approval for one deterministic Linux file write.",
      calls: [call("linux-write", "local_agent_write_file", {
        path: "approval-write.txt",
        content: "approved file write\n",
      })],
    },
  };

  return routes[operation];
}

function getMissingSelectedTools(
  calls: readonly ProviderToolCall[],
  selectedTools: readonly { name: string }[],
): string[] {
  const selectedNames = new Set(selectedTools.map(tool => tool.name));
  return [...new Set(calls.map(call => call.toolName))]
    .filter(toolName => !selectedNames.has(toolName));
}

function formatMissingToolSelection(toolNames: readonly string[]): string {
  return `Enable the following tool functions before running this demo: ${toolNames.join(", ")}.`;
}

function readLastUserText(options: LLMResponseOptions): string {
  const message = [...options.messages].reverse().find(candidate => candidate.role === "user");
  if (!message) return "";
  return message.content
    .filter((item): item is Extract<typeof item, { type: "text" | "reasoning_text" | "intermediate_text" }> => (
      item.type === "text" || item.type === "intermediate_text"
    ))
    .map(item => item.text)
    .join("\n");
}

function createContinuation(runId: string, text: string): ExampleProviderContinuation {
  return {
    turnId: `example-turn-${runId}`,
    preToolDisplay: {
      contentItemId: PRE_TOOL_CONTENT_ITEM_ID,
      text,
    },
  };
}

function requireContinuation(
  continuation: ExampleProviderContinuation | null,
): ExampleProviderContinuation {
  if (!continuation) {
    throw new TypeError("Example provider continuation is unavailable.");
  }
  return continuation;
}

function validateContinuation(value: unknown): ExampleProviderContinuation {
  if (!isRecord(value) || !hasExactKeys(value, ["preToolDisplay", "turnId"])) {
    throw new TypeError("Example provider approval continuation is invalid.");
  }
  if (typeof value.turnId !== "string" || !value.turnId.trim()) {
    throw new TypeError("Example provider approval continuation is invalid.");
  }
  const display = value.preToolDisplay;
  if (!isRecord(display) || !hasExactKeys(display, ["contentItemId", "text"])) {
    throw new TypeError("Example provider approval continuation is invalid.");
  }
  if (typeof display.contentItemId !== "string" || !display.contentItemId.trim()
    || typeof display.text !== "string" || !display.text.trim()) {
    throw new TypeError("Example provider approval continuation is invalid.");
  }
  return {
    turnId: value.turnId,
    preToolDisplay: {
      contentItemId: display.contentItemId,
      text: display.text,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actualKeys = Object.keys(value);
  return actualKeys.length === keys.length && actualKeys.every(key => keys.includes(key));
}

function assertSupportedModel(model: string): void {
  if (model !== EXAMPLE_PROVIDER_MODEL) {
    throw new TypeError("The selected example provider model is unsupported.");
  }
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
}

function intermediateTextEvent(
  options: LLMResponseOptions,
  continuation: ExampleProviderContinuation,
  sequence: number,
): LLMExecutionEvent {
  return {
    event: "message.intermediate.completed",
    type: "message.intermediate.completed",
    sequence_number: sequence,
    message: {
      role: "assistant",
      conversationId: options.conversationId ?? undefined,
      content: [{
        type: "intermediate_text",
        contentItemId: continuation.preToolDisplay.contentItemId,
        text: continuation.preToolDisplay.text,
      }],
    },
  };
}

function* emitTerminalText(
  options: LLMResponseOptions,
  text: string,
  streamText: boolean,
): Generator<LLMExecutionEvent> {
  if (streamText) {
    yield {
      event: "message.delta",
      type: "message.delta",
      contentItemId: FINAL_CONTENT_ITEM_ID,
      delta: text,
      sequence_number: 1,
    };
  }
  yield {
    event: "message.completed",
    type: "message.completed",
    sequence_number: streamText ? 2 : 1,
    message: createMessage(options, [{
      type: "text",
      contentItemId: FINAL_CONTENT_ITEM_ID,
      text,
    }]),
  };
}

function completedMessage(
  options: LLMResponseOptions,
  continuation: ExampleProviderContinuation,
  toolInvocations: readonly ContentItem[],
  text: string,
  sequence: number,
): LLMExecutionEvent {
  const prefix = mergeContentItems(
    options.assistantContentPrefix ?? [],
    [{
      type: "intermediate_text",
      contentItemId: continuation.preToolDisplay.contentItemId,
      text: continuation.preToolDisplay.text,
    }],
    toolInvocations,
  );
  return {
    event: "message.completed",
    type: "message.completed",
    sequence_number: sequence,
    message: createMessage(options, [
      ...prefix,
      { type: "text", contentItemId: FINAL_CONTENT_ITEM_ID, text },
    ]),
  };
}

function createMessage(
  options: LLMResponseOptions,
  content: MessageContentInput[],
): Message<MessageContentInput> {
  return {
    role: "assistant",
    conversationId: options.conversationId ?? undefined,
    content,
  };
}

function mergeContentItems(...collections: readonly (readonly ContentItem[])[]): ContentItem[] {
  const merged: ContentItem[] = [];
  const indexes = new Map<string, number>();
  for (const item of collections.flat()) {
    const key = contentItemKey(item);
    if (!key) {
      merged.push(item);
      continue;
    }
    const index = indexes.get(key);
    if (index === undefined) {
      indexes.set(key, merged.length);
      merged.push(item);
    } else {
      merged[index] = item;
    }
  }
  return merged;
}

function contentItemKey(item: ContentItem): string | null {
  if (item.type === "tool_invocation") return `tool:${item.toolInvocationId}`;
  return item.contentItemId ? `${item.type}:${item.contentItemId}` : null;
}

function formatOutcomes(outcomes: readonly ProviderToolCallOutcome[]): string {
  const completed = outcomes.filter(outcome => outcome.status === "completed").length;
  const failed = outcomes.filter(outcome => outcome.status === "failed").length;
  const skipped = outcomes.filter(outcome => outcome.status === "skipped").length;
  const parts = [`${completed} completed`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} rejected or skipped`);
  return `The example provider finished the tool batch: ${parts.join(", ")}.`;
}
