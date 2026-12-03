import * as dotenv from "dotenv";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

const [{ startConnectedDeviceMqttGatewayWorker }, { createBackendOptions }] = await Promise.all([
  import("@gaia-framework/backend-core"),
  import("../backendOptions.js"),
]);

await startConnectedDeviceMqttGatewayWorker(createBackendOptions());
