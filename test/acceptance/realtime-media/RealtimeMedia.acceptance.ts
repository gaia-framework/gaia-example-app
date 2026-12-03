import test from "node:test";

const enabled = process.env.GAIA_RUN_REALTIME_MEDIA_ACCEPTANCE === "true";
const soakSeconds = enabled ? boundedInteger("GAIA_ACCEPTANCE_SOAK_SECONDS", 0, 0, 7_200) : 0;
if (soakSeconds > 0 && soakSeconds < 60) {
  throw new Error("GAIA_ACCEPTANCE_SOAK_SECONDS must be 0 or between 60 and 7200");
}

const concurrency = enabled && soakSeconds > 0
  ? boundedInteger("GAIA_ACCEPTANCE_SOAK_CONCURRENCY", 1, 1, 4)
  : 1;
const cycleSeconds = enabled
  ? boundedInteger("GAIA_ACCEPTANCE_SOAK_CYCLE_TIMEOUT_SECONDS", 360, 60, 600)
  : 360;

test("realtime media: publish, authorize viewers, record, snapshot and stop", {
  skip: !enabled,
  concurrency,
  timeout: (soakSeconds + cycleSeconds + 120) * 1_000,
}, async suite => {
  const { runRealtimeMediaScenario } = await import("./support/RealtimeMediaScenario.js");
  const interruptPublisher = process.env.GAIA_ACCEPTANCE_INTERRUPT_PUBLISHER === "true"
    || (soakSeconds > 0 && process.env.GAIA_ACCEPTANCE_INTERRUPT_PUBLISHER === undefined);
  const deadline = Date.now() + soakSeconds * 1_000;
  let failed = false;
  let cycle = 0;

  do {
    const pending: Promise<void>[] = [];
    cycle += 1;

    await Promise.all(Array.from({ length: concurrency }, (_, worker) => suite.test(
      `cycle ${cycle}, stream ${worker + 1}`,
      { timeout: cycleSeconds * 1_000 },
      context => {
        const execution = runRealtimeMediaScenario(context.signal, interruptPublisher).then(() => {
          context.signal.throwIfAborted();
        }).catch(error => {
          failed = true;
          throw safeFailure(error);
        });
        pending.push(execution);
        return execution;
      },
    )));

    // A timed-out subtest aborts its scenario; wait for owned resources to close.
    await Promise.allSettled(pending);
  } while (soakSeconds > 0 && Date.now() < deadline && !failed && !suite.signal.aborted);
});

function boundedInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name];
  const value = raw == null || raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function safeFailure(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = message
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(["']?(?:authorization|password|secret|token|credential|certificate)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)\s+[^\s,;}"']+|[^\s,;}"']+)/gi, "$1[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token-redacted]")
    .replace(/https?:\/\/[^\s"']+/gi, "[url-redacted]");

  return new Error(redacted.slice(-16 * 1_024));
}
