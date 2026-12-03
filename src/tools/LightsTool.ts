import {
  BaseTool,
  defineFunctionToolSchemas,
  services,
  ToolFunctionSpec,
  type ConnectedDeviceActionsService,
  type ToolExecutionContext,
} from "@gaia-framework/backend-core";
import { connectedDeviceIdParameter } from "./connectedDeviceSchema.js";

const lightsToolSchemas = defineFunctionToolSchemas({
  lights_turn_on: {
    name: "lights_turn_on",
    description: "Turn on a connected lights actuator zone.",
    parameters: {
      type: "object",
      properties: {
        zone: { type: "string", description: "The lights zone to turn on.", example: "office" },
        deviceId: connectedDeviceIdParameter,
      },
      required: ["zone"],
    },
  },
  lights_turn_off: {
    name: "lights_turn_off",
    description: "Turn off a connected lights actuator zone.",
    parameters: {
      type: "object",
      properties: {
        zone: { type: "string", description: "The lights zone to turn off.", example: "office" },
        deviceId: connectedDeviceIdParameter,
      },
      required: ["zone"],
    },
  },
  lights_set_brightness: {
    name: "lights_set_brightness",
    description: "Set brightness for a connected lights actuator zone.",
    parameters: {
      type: "object",
      properties: {
        zone: { type: "string", description: "The lights zone to adjust.", example: "office" },
        brightness: {
          type: "number",
          description: "Brightness percentage from 0 to 100.",
          minimum: 0,
          maximum: 100,
        },
        deviceId: connectedDeviceIdParameter,
      },
      required: ["zone", "brightness"],
    },
  },
});

interface LightsToolArgs {
  zone: string;
  brightness?: number;
  deviceId?: string;
}

const lightMutationApproval = {
  mode: "always" as const,
  approvalCategory: "connected_device_light_control",
  summary: "Control this connected-device light",
};

export class LightsTool extends BaseTool {
  id = "lights";
  description = "Control connected virtual or hardware lights actuators.";

  constructor(private readonly connectedDeviceActions?: ConnectedDeviceActionsService) {
    super();
  }

  getFunctions(): ToolFunctionSpec[] {
    return [
      {
        schema: lightsToolSchemas.lights_turn_on,
        approval: lightMutationApproval,
        handler: (args: LightsToolArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.invokeLightAction(userId, "lights_turn_on", args, context?.abortSignal),
      },
      {
        schema: lightsToolSchemas.lights_turn_off,
        approval: lightMutationApproval,
        handler: (args: LightsToolArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.invokeLightAction(userId, "lights_turn_off", args, context?.abortSignal),
      },
      {
        schema: lightsToolSchemas.lights_set_brightness,
        approval: lightMutationApproval,
        handler: (args: LightsToolArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.invokeLightAction(userId, "lights_set_brightness", args, context?.abortSignal),
      },
    ];
  }

  private async invokeLightAction(userId: string, action: string, args: LightsToolArgs, signal?: AbortSignal) {
    return (this.connectedDeviceActions ?? services.connectedDeviceActions).invoke(userId, {
      action,
      payload: {
        zone: args.zone,
        brightness: args.brightness,
      },
      deviceId: args.deviceId,
      requiredPermission: "write",
      timeoutMs: 10_000,
      signal,
    });
  }
}
