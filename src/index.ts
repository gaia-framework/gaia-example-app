import * as dotenv from "dotenv";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

import { createGaiaBackend } from "@gaia-framework/backend-core";
import { createBackendOptions } from "./backendOptions.js";
import { registerRouters } from "./routers/registerRouters.js";

console.info("Starting GAIA backend...");

const backend = createGaiaBackend(createBackendOptions())
  .configureRouters(registerRouters);
let starting: Promise<unknown>;
let stopping: Promise<void> | undefined;
let handlingSignal = false;

// Wait for startup to settle, then release resources once.
function stopBackend(): Promise<void> {
  stopping ??= starting.catch(() => undefined).then(() => backend.shutdown());

  return stopping;
}

function shutdown() {
  if (handlingSignal) {
    return;
  }

  handlingSignal = true;

  void stopBackend().then(
    () => process.exit(0),
    error => {
      console.error("Backend shutdown failed:", error);
      process.exit(1);
    },
  );
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

try {
  starting = backend.start();
  await starting;
} catch (error) {
  console.error("Fatal error during backend startup:", error);

  try {
    await stopBackend();
  } catch (shutdownError) {
    console.error("Cleanup after startup failure failed:", shutdownError);
  }

  process.exit(1);
}
