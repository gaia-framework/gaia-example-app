import type {
  GaiaBackendOptions,
  LLMProviderFactoryRegistration,
} from "@gaia-framework/backend-core";
import { openApiMetadata } from "./openapi/metadata.js";
import {
  ExampleLLMProvider,
  exampleProviderContinuationCodec,
  type ExampleProviderContinuation,
} from "./llms/example/ExampleLLMProvider.js";
import { LightsTool } from "./tools/LightsTool.js";
import { PiTool } from "./tools/PiTool.js";
import { HelloWorldTool, toolSpec } from "./tools/tools.js";

export function createBackendOptions(): GaiaBackendOptions {
  const exampleProviderFactory: LLMProviderFactoryRegistration<ExampleProviderContinuation> = {
    id: "example-provider",
    toolApprovals: {
      continuationCodec: exampleProviderContinuationCodec,
    },
    create: runtime => new ExampleLLMProvider(runtime.toolCalls),
  };

  return {
    openapi: openApiMetadata,
    tools: [toolSpec, new HelloWorldTool(), new LightsTool(), new PiTool()],
    deviceRuntimes: [
      {
        name: "pi",
        displayName: "Raspberry Pi hardware",
        description: "GPIO, camera, sensors, and servo actions on physical or virtual Pi environments.",
        defaultDeviceKind: "raspberry_pi",
        defaultLabel: "Raspberry Pi hardware",
        exampleDeviceName: "workbench-pi",
        identityMode: "standalone",
        transport: "local_agent_websocket",
        supportedTransports: ["local_agent_websocket", "mqtt"],
        physicalLink: "websocket",
      },
      {
        name: "linux",
        displayName: "Linux computer agent",
        description: "Files, shell, OS inspection, screenshots, mouse, and keyboard on Linux desktops, servers, VMs, or Raspberry Pi.",
        defaultDeviceKind: "linux_agent",
        defaultLabel: "Linux computer agent",
        exampleDeviceName: "linux-host",
        identityMode: "standalone",
        transport: "local_agent_websocket",
        supportedTransports: ["local_agent_websocket", "mqtt"],
        physicalLink: "websocket",
      },
      {
        name: "arduino",
        displayName: "Arduino USB bridge",
        runtimeKind: "local_agent",
        description: "Host-bridge Arduino runtime for USB serial actions and events.",
        defaultDeviceKind: "arduino_serial_controller",
        defaultLabel: "Workbench Arduino Controller",
        exampleDeviceName: "workbench-arduino",
        identityMode: "bridged",
        transport: "usb_serial_bridge",
        physicalLink: "usb-serial",
        gatewayDeviceId: null,
      },
      {
        name: "arduino-uno-r4-wifi",
        displayName: "Arduino UNO R4 WiFi standalone",
        runtimeKind: "embedded_http",
        description: "Standalone embedded HTTP runtime for UNO R4 WiFi and ESP32-class boards.",
        defaultDeviceKind: "arduino_uno_r4_wifi",
        defaultLabel: "Standalone Arduino",
        exampleDeviceName: "standalone-arduino",
        identityMode: "standalone",
        transport: "embedded_http",
        physicalLink: "wifi",
      },
    ],
    llmProviderFactories: [
      exampleProviderFactory as unknown as LLMProviderFactoryRegistration,
    ],
  };
}
