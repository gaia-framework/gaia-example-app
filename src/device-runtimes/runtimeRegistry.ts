import type { DeviceRuntimeDefinition } from "@gaia-framework/local-agent/device-runtime-cli";
import { arduinoSerialRuntime } from "@gaia-framework/arduino-serial-runtime";
import { raspberryPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { linuxRuntime } from "./linux/linuxRuntime.js";

export const deviceRuntimes: Record<string, DeviceRuntimeDefinition> = {
  arduino: arduinoSerialRuntime,
  linux: linuxRuntime,
  pi: raspberryPiRuntime,
};
