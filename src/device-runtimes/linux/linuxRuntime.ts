import type { DeviceRuntimeDefinition } from "@gaia-framework/local-agent/device-runtime-cli";
import { linuxRuntimeDefinition } from "@gaia-framework/local-agent/linux-runtime";

export const linuxRuntime: DeviceRuntimeDefinition = {
  ...linuxRuntimeDefinition,
  displayName: "Linux computer agent",
  defaultDeviceName: "Linux computer agent",
  defaultLabel: "Linux computer agent device runtime",
};
