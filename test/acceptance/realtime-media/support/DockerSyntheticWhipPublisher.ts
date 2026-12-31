import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type {
  RealtimeMediaPublisherCloseResult,
  RealtimeMediaPublisherHandle,
  RealtimeMediaPublisherRequest,
  RealtimeMediaRuntimeSource,
} from "@gaia-framework/local-agent";

const DEFAULT_IMAGE = "gaia-realtime-media-synthetic-publisher:local";
const ACCEPTANCE_LABEL = "gaia.realtime-media.acceptance";
const ACCEPTANCE_RECONNECT_DELAY_MS = 7_500;

// Check before passing the bearer grant to Docker, including when using a custom publisher image.
export function publisherTransportArgs(endpoint: string, allowHttp: string | undefined): string[] {
  const url = URL.parse(endpoint);
  if (!url?.hostname || url.username || url.password || !/^https?:\/\/[^/]/i.test(endpoint) || /[\r\n#\\]/.test(endpoint)) {
    throw new Error("Invalid synthetic publisher endpoint");
  }
  if (url.protocol === "https:") return [];
  if (url.protocol === "http:" && allowHttp === "true") {
    return ["--env", "GAIA_ACCEPTANCE_ALLOW_INSECURE_HTTP=true"];
  }
  throw new Error("The synthetic publisher requires HTTPS. For isolated HTTP tests only, set GAIA_ACCEPTANCE_ALLOW_INSECURE_HTTP=true.");
}

export class DockerSyntheticWhipPublisher implements RealtimeMediaRuntimeSource {
  private readonly ownerId = randomUUID();
  private readonly activeContainers = new Set<string>();
  private readonly observedStates: Array<"live" | "reconnecting"> = [];
  private readonly stateWaiters = new Set<() => void>();
  private readonly publishers = new Set<() => Promise<void>>();
  private activeContainerName?: string;
  private activeClient?: PublisherProcess;
  private started = false;
  private transportError?: Error;

  // The device runtime reports a generic publisher_start_failed to the server.
  // Surface the local configuration error to the test without logging the grant.
  checkTransport(): void {
    if (this.transportError) throw this.transportError;
  }

  readonly descriptor = {
    sourceId: "synthetic-camera",
    label: "Synthetic acceptance camera",
    kinds: ["video" as const],
    profiles: [{
      id: "h264-720p15",
      kind: "video" as const,
      codec: "h264" as const,
      width: 1280,
      height: 720,
      framesPerSecond: 15,
      bitrateBps: 2_000_000,
    }],
    publisherModes: ["whip" as const],
  };

  constructor(private readonly image = process.env.GAIA_ACCEPTANCE_PUBLISHER_IMAGE?.trim() || DEFAULT_IMAGE) {}

  async start(request: RealtimeMediaPublisherRequest, signal: AbortSignal): Promise<RealtimeMediaPublisherHandle> {
    if (signal.aborted) throw new Error("Synthetic publisher start was canceled");
    const listeners = new Set<(state: "live" | "reconnecting", reason?: string) => void>();
    let active: Awaited<ReturnType<DockerSyntheticWhipPublisher["startContainer"]>> | undefined
      = await this.startContainer(request);
    let stopping = false;
    let reconnectDelayMs = ACCEPTANCE_RECONNECT_DELAY_MS;
    let leaseExpiresAt = Date.parse(request.leaseExpiresAt);
    let resolveClosed!: (result: RealtimeMediaPublisherCloseResult) => void;
    const closed = new Promise<RealtimeMediaPublisherCloseResult>(resolve => { resolveClosed = resolve; });
    const lifecycle = new AbortController();
    const stop = async () => {
      stopping = true;
      lifecycle.abort();
      const current = active;
      if (current) {
        await this.removeOwnedContainer(current.containerName);
        current.child.kill("SIGTERM");
      }
      await closed;
    };
    const abort = () => { void stop(); };
    signal.addEventListener("abort", abort, { once: true });

    const isStopping = () => stopping || signal.aborted;
    const terminalState = (): RealtimeMediaPublisherCloseResult | undefined => {
      if (isStopping()) return { state: "stopped" };
      if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) {
        return { state: "expired", reason: "publisher_lease_expired" };
      }
      return undefined;
    };
    const notify = (state: "live" | "reconnecting", reason?: string) => {
      this.observeState(state);
      for (const listener of listeners) {
        if (state === "live") listener(state);
        else listener(state, reason ?? "publisher_interrupted");
      }
    };

    const run = async (): Promise<RealtimeMediaPublisherCloseResult> => {
      while (active) {
        const result = await active.closed;
        await this.removeOwnedContainer(active.containerName);
        this.clearActiveContainer(active.containerName);
        active = undefined;
        const closedState = terminalState();
        if (closedState) return closedState;

        notify("reconnecting", result.reason);
        while (!active && !isStopping()) {
          await abortableDelay(reconnectDelayMs, lifecycle.signal);
          const delayedState = terminalState();
          if (delayedState) return delayedState;
          try {
            active = await this.startContainer(request);
            if (isStopping()) {
              await this.removeOwnedContainer(active.containerName);
              active.child.kill("SIGTERM");
              break;
            }
            reconnectDelayMs = ACCEPTANCE_RECONNECT_DELAY_MS;
            notify("live");
          } catch {
            reconnectDelayMs = Math.min(15_000, reconnectDelayMs * 2);
          }
        }
      }
      return { state: "failed", reason: "synthetic_publisher_unavailable" };
    };
    this.publishers.add(stop);
    const finish = (result: RealtimeMediaPublisherCloseResult) => {
      this.publishers.delete(stop);
      signal.removeEventListener("abort", abort);
      resolveClosed(result);
    };
    void run().then(finish, () => finish({ state: "failed", reason: "synthetic_publisher_failed" }));

    return {
      closed,
      onState(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      renewLease(value) {
        const renewedLeaseExpiresAt = Date.parse(value);
        if (Number.isFinite(renewedLeaseExpiresAt)) leaseExpiresAt = renewedLeaseExpiresAt;
      },
      restart: async () => {
        if (stopping || signal.aborted || !active) return;
        const current = active;
        await this.removeOwnedContainer(current.containerName);
        current.child.kill("SIGTERM");
      },
      stop,
    };
  }

  private async startContainer(request: RealtimeMediaPublisherRequest): Promise<{ containerName: string; closed: Promise<RealtimeMediaPublisherCloseResult>; child: PublisherProcess }> {
    let transportArgs: string[];
    try {
      transportArgs = publisherTransportArgs(request.grant.endpoint, process.env.GAIA_ACCEPTANCE_ALLOW_INSECURE_HTTP);
    } catch (error) {
      if (error instanceof Error) this.transportError = error;
      throw error;
    }
    const containerName = `gaia-rm-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const child = spawn("docker", [
      "run", "--rm", "-i", "--name", containerName,
      "--label", `${ACCEPTANCE_LABEL}=true`,
      "--label", `gaia.realtime-media.acceptance-owner=${this.ownerId}`,
      ...(process.env.GAIA_ACCEPTANCE_PUBLISHER_NETWORK?.trim()
        ? ["--network", process.env.GAIA_ACCEPTANCE_PUBLISHER_NETWORK.trim()]
        : []),
      ...transportArgs,
      this.image,
    ], {
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    const closed = observeClose(child);
    child.stderr.resume();
    await waitForSpawn(child);
    this.started = true;
    this.activeContainers.add(containerName);
    this.activeContainerName = containerName;
    this.activeClient = child;
    child.stdin.end(`${request.grant.endpoint}\n${request.grant.bearerToken}\n`);
    return { containerName, closed, child };
  }

  private clearActiveContainer(containerName: string): void {
    if (this.activeContainerName !== containerName) return;
    this.activeContainerName = undefined;
    this.activeClient = undefined;
  }

  private async removeOwnedContainer(containerName: string): Promise<void> {
    await removeContainer(containerName);
    this.activeContainers.delete(containerName);
  }

  async interruptForAcceptance(): Promise<void> {
    if (!this.activeContainerName) throw new Error("Synthetic publisher is not active");
    const containerName = this.activeContainerName;
    const client = this.activeClient;
    await removeContainer(containerName);
    client?.kill("SIGTERM");
  }

  async waitForStateForAcceptance(state: "live" | "reconnecting", timeoutMs = 10_000): Promise<void> {
    if (this.observedStates.includes(state)) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stateWaiters.delete(check);
        reject(new Error(`Synthetic publisher did not emit ${state}`));
      }, timeoutMs);
      const check = () => {
        if (!this.observedStates.includes(state)) return;
        clearTimeout(timer);
        this.stateWaiters.delete(check);
        resolve();
      };
      this.stateWaiters.add(check);
    });
  }

  hasActivePublisherForAcceptance(): boolean {
    return this.activeContainerName !== undefined;
  }

  async cleanup(): Promise<void> {
    await Promise.all([...this.publishers].map(stop => stop()));
    await Promise.all([...this.activeContainers].map(async containerName => {
      await removeContainer(containerName);
      this.activeContainers.delete(containerName);
    }));
    this.activeContainerName = undefined;
    this.activeClient?.kill("SIGTERM");
    this.activeClient = undefined;
    if (this.started) await verifyNoOwnedContainers(this.ownerId);
  }

  private observeState(state: "live" | "reconnecting"): void {
    this.observedStates.push(state);
    for (const waiter of this.stateWaiters) waiter();
  }
}

type PublisherProcess = ChildProcessByStdio<Writable, null, Readable>;

function waitForSpawn(child: PublisherProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", () => reject(new Error("Synthetic publisher process could not start")));
  });
}

function observeClose(child: PublisherProcess): Promise<RealtimeMediaPublisherCloseResult> {
  return new Promise(resolve => {
    child.once("close", code => resolve(code === 0
      ? { state: "stopped" }
      : { state: "failed", reason: "synthetic_publisher_exited" }));
    child.once("error", () => resolve({ state: "failed", reason: "synthetic_publisher_unavailable" }));
  });
}

async function verifyNoOwnedContainers(ownerId: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("docker", ["ps", "--all", "--quiet", "--filter", `label=gaia.realtime-media.acceptance-owner=${ownerId}`], {
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 15_000, killSignal: "SIGKILL",
    });
    let found = false;
    child.stdout.on("data", (value: Buffer) => { found ||= value.toString().trim().length > 0; });
    child.once("error", () => reject(new Error("Synthetic publisher cleanup could not be verified")));
    child.once("close", code => {
      if (code !== 0 || found) reject(new Error("Synthetic publisher cleanup left a container or could not be verified"));
      else resolve();
    });
  });
}

async function removeContainer(containerName: string): Promise<void> {
  await new Promise<void>(resolve => {
    const child = spawn("docker", ["rm", "--force", containerName], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
