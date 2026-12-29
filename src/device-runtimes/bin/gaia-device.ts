import * as dotenv from "dotenv";
import { createDeviceRuntimeCli } from "@gaia-framework/local-agent/device-runtime-cli";
import { deviceRuntimes } from "../runtimeRegistry.js";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

try {
  await createDeviceRuntimeCli({
    commandName: "gaia-device",
    runtimes: deviceRuntimes,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
