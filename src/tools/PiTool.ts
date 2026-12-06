import {
  BaseTool,
  defineFunctionToolSchemas,
  services,
  ToolFunctionSpec,
  type ConnectedDeviceActionsService,
  type ToolExecutionContext,
} from "@gaia-framework/backend-core";
import { PI_CAMERA_CAPTURE_DIMENSIONS } from "@gaia-framework/raspberry-pi-runtime";
import { connectedDeviceIdParameter } from "./connectedDeviceSchema.js";

const piToolSchemas = defineFunctionToolSchemas({
  sensor_read_temperature: {
    name: "sensor_read_temperature",
    description: "Read a temperature sensor on the selected Pi. The default sensor is ambient. Specify bench for the sensor used by the Pi temperature event stream.",
    parameters: {
      type: "object",
      properties: {
        sensorId: { type: "string", description: "Sensor identifier to read.", example: "bench" },
        deviceId: connectedDeviceIdParameter,
      },
    },
  },
  sensor_read_motion: {
    name: "sensor_read_motion",
    description: "Read the current state of a PIR motion sensor from a connected Pi device runtime.",
    parameters: {
      type: "object",
      properties: {
        sensorId: { type: "string", description: "Motion sensor identifier to read.", example: "pir" },
        deviceId: connectedDeviceIdParameter,
      },
    },
  },
  servo_set_angle: {
    name: "servo_set_angle",
    description: "Set a servo angle through a connected Pi device runtime.",
    parameters: {
      type: "object",
      properties: {
        channel: {
          type: "number",
          description: "Servo channel number.",
          minimum: 0,
        },
        angle: {
          type: "number",
          description: "Servo angle in degrees.",
          minimum: 0,
          maximum: 180,
        },
        deviceId: connectedDeviceIdParameter,
      },
      required: ["channel", "angle"],
    },
  },
  camera_capture_snapshot: {
    name: "camera_capture_snapshot",
    description: "Capture one still image through a connected Pi camera and store it as GAIA Media.",
    parameters: {
      type: "object",
      properties: {
        width: {
          type: "integer",
          description: "Requested image width in pixels. Defaults to 1280.",
          minimum: PI_CAMERA_CAPTURE_DIMENSIONS.minimumWidth,
          maximum: PI_CAMERA_CAPTURE_DIMENSIONS.maximumWidth,
        },
        height: {
          type: "integer",
          description: "Requested image height in pixels. Defaults to 720.",
          minimum: PI_CAMERA_CAPTURE_DIMENSIONS.minimumHeight,
          maximum: PI_CAMERA_CAPTURE_DIMENSIONS.maximumHeight,
        },
        deviceId: connectedDeviceIdParameter,
      },
    },
  },
});

interface SensorReadTemperatureArgs {
  sensorId?: string;
  deviceId?: string;
}

interface SensorReadMotionArgs {
  sensorId?: string;
  deviceId?: string;
}

interface ServoSetAngleArgs {
  channel: number;
  angle: number;
  deviceId?: string;
}

interface CameraCaptureSnapshotArgs {
  width?: number;
  height?: number;
  deviceId?: string;
}

export function createCameraCapturePayload(args: CameraCaptureSnapshotArgs): Record<string, number> {
  return {
    ...(args.width === undefined ? {} : { width: args.width }),
    ...(args.height === undefined ? {} : { height: args.height }),
  };
}

export class PiTool extends BaseTool {
  id = "pi";
  description = "Control and inspect connected Raspberry Pi device runtimes.";

  constructor(private readonly connectedDeviceActions?: ConnectedDeviceActionsService) {
    super();
  }

  getFunctions(): ToolFunctionSpec[] {
    return [
      {
        schema: piToolSchemas.sensor_read_temperature,
        handler: (args: SensorReadTemperatureArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.actions.invoke(userId, {
            action: "sensor_read_temperature",
            payload: { sensorId: args.sensorId ?? "ambient" },
            deviceId: args.deviceId,
            requiredPermission: "read",
            timeoutMs: 10_000,
            signal: context?.abortSignal,
          }),
      },
      {
        schema: piToolSchemas.sensor_read_motion,
        handler: (args: SensorReadMotionArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.actions.invoke(userId, {
            action: "sensor_read_motion",
            payload: { sensorId: args.sensorId ?? "pir" },
            deviceId: args.deviceId,
            requiredPermission: "read",
            timeoutMs: 10_000,
            signal: context?.abortSignal,
          }),
      },
      {
        schema: piToolSchemas.servo_set_angle,
        approval: {
          mode: "always",
          approvalCategory: "connected_device_servo_control",
          summary: "Move this connected-device servo",
        },
        handler: (args: ServoSetAngleArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.actions.invoke(userId, {
            action: "servo_set_angle",
            payload: { channel: args.channel, angle: args.angle },
            deviceId: args.deviceId,
            requiredPermission: "write",
            timeoutMs: 10_000,
            signal: context?.abortSignal,
          }),
      },
      {
        schema: piToolSchemas.camera_capture_snapshot,
        approval: {
          mode: "always",
          approvalCategory: "connected_device_camera_capture",
          summary: "Capture an image from this connected device",
        },
        handler: (args: CameraCaptureSnapshotArgs, userId: string, _conversationId?: string, context?: ToolExecutionContext) =>
          this.actions.invoke(userId, {
            action: "camera_capture_image",
            payload: createCameraCapturePayload(args),
            deviceId: args.deviceId,
            requiredPermission: "read",
            timeoutMs: 120_000,
            signal: context?.abortSignal,
          }),
      },
    ];
  }

  private get actions(): ConnectedDeviceActionsService {
    return this.connectedDeviceActions ?? services.connectedDeviceActions;
  }

}
