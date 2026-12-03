import * as dotenv from "dotenv";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

const { startVoiceMediaWorker } = await import("@gaia-framework/backend-core");

await startVoiceMediaWorker();
