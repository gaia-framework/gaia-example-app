import http from "node:http";
import { WebSocketServer } from "ws";
import { startArduinoRuntime } from "@gaia-framework/arduino-serial-runtime";
import { FakeSerialTransport } from "@gaia-framework/device-runtime-core";

const deviceKey = "gdk_arduino1_smoke-device-secret";

async function main(): Promise<void> {
  let nextSession = 1;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/sessions/local-agent") {
      if (req.headers.authorization !== `Bearer ${deviceKey}`) {
        res.statusCode = 401;
        res.end();
        return;
      }

      req.resume();
      req.on("end", () => {
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          sessionId: `arduino-smoke-session-${nextSession++}`,
          status: "pending",
        }));
      });
      return;
    }

    if (req.method === "POST" && req.url === "/api/v1/sessions/local-agent/verify") {
      if (req.headers.authorization !== `Bearer ${deviceKey}`) {
        res.statusCode = 401;
        res.end();
        return;
      }

      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ access_token: "arduino-smoke-scoped-token" }));
      return;
    }

    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/local-agent" });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected smoke server address");
  }

  const fakeSerial = new FakeSerialTransport((line, transport) => {
    const message = JSON.parse(line);
    if (message.type === "hello") {
      transport.emitLine({
        type: "hello",
        device: "arduino_uno_r4_wifi",
        name: "Smoke Arduino Controller",
        firmwareVersion: "smoke-1.0.0",
        actions: [
          {
            action: "arduino_ping",
            capability: "arduino",
            capabilityLabel: "Arduino",
            label: "Ping",
            kind: "sensor",
          },
          {
            action: "led_set_state",
            capability: "led",
            capabilityLabel: "LED",
            label: "Set built-in LED",
            kind: "actuator",
            parameters: [
              { name: "on", label: "On", type: "boolean", required: true },
            ],
          },
        ],
        events: [
          {
            event: "button.pressed",
            capability: "button",
            capabilityLabel: "Button",
            label: "Button pressed",
          },
        ],
      });
      transport.emitLine("{not-json");
      return;
    }

    if (message.action === "arduino_ping") {
      transport.emitLine({
        id: message.id,
        success: true,
        payload: { ok: true, device: "arduino_uno_r4_wifi" },
      });
      return;
    }

    if (message.action === "led_set_state") {
      transport.emitLine({
        id: message.id,
        success: true,
        payload: { on: Boolean(message.payload?.on), source: "builtin-led" },
      });
      transport.emitLine({
        id: message.id,
        success: true,
        payload: { duplicate: true },
      });
      setTimeout(() => transport.emitLine({
        event: "button.pressed",
        payload: { button: "A" },
        severity: "info",
      }), 100);
      return;
    }

    transport.emitLine({
      id: message.id,
      success: false,
      error: "Unknown smoke action",
    });
  });

  const backendApiUrl = `http://127.0.0.1:${address.port}/api/v1`;
  const backendWsUrl = `ws://127.0.0.1:${address.port}/local-agent`;
  const responses = new Map<string, any>();
  const deviceEvents: any[] = [];
  let helloPayload: any;

  const done = withTimeout(new Promise<void>((resolve, reject) => {
    wss.once("connection", socket => {
      socket.on("message", message => {
        const parsed = JSON.parse(message.toString());
        if (parsed.type === "local_agent_hello") {
          helloPayload = parsed.payload;
          socket.send(JSON.stringify({
            type: "local_agent_device_registered",
            payload: { deviceId: "arduino-smoke-device" },
          }));
          socket.send(JSON.stringify({ id: "smoke-ping", action: "arduino_ping", payload: {} }));
          socket.send(JSON.stringify({ id: "smoke-led-on", action: "led_set_state", payload: { on: true } }));
          return;
        }

        if (parsed.type === "device_event") {
          deviceEvents.push(parsed);
          if (responses.size === 2) resolve();
          return;
        }

        if (parsed.type === "local_agent_heartbeat" || typeof parsed.id !== "string") {
          return;
        }

        responses.set(parsed.id, parsed);
        if (responses.size === 2 && deviceEvents.length > 0) resolve();
      });
      socket.on("error", reject);
    });
  }), 5_000, () => `Timed out waiting for Arduino smoke. hello=${JSON.stringify(helloPayload)} responses=${JSON.stringify([...responses.values()])} events=${JSON.stringify(deviceEvents)}`);

  const runtime = await startArduinoRuntime({
    backendApiUrl,
    backendWsUrl,
    deviceKey,
    deviceId: "arduino-smoke-device",
    deviceName: "Smoke Arduino Controller",
    label: "Smoke Arduino Controller device runtime",
    transport: fakeSerial,
  });

  await done;

  if (!fakeSerial.opened || fakeSerial.closed) {
    throw new Error("Fake serial transport did not open correctly");
  }
  if (!helloPayload?.supportedActions?.includes("arduino_ping") || !helloPayload?.supportedActions?.includes("led_set_state")) {
    throw new Error(`Arduino runtime hello did not advertise expected supportedActions: ${JSON.stringify(helloPayload)}`);
  }
  if (helloPayload?.identityMode !== "bridged"
    || helloPayload?.transport !== "usb_serial_bridge"
    || helloPayload?.physicalLink !== "usb-serial") {
    throw new Error(`Arduino runtime hello did not advertise expected identity metadata: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.actionDescriptors?.some((descriptor: any) =>
    descriptor.action === "led_set_state"
    && descriptor.kind === "actuator"
    && descriptor.parameters?.some((parameter: any) => parameter.name === "on" && parameter.type === "boolean")
  )) {
    throw new Error(`Arduino runtime hello did not advertise LED descriptor parameters: ${JSON.stringify(helloPayload)}`);
  }
  if (!helloPayload?.supportedEvents?.includes("button.pressed")) {
    throw new Error(`Arduino runtime hello did not advertise button events: ${JSON.stringify(helloPayload)}`);
  }
  assertSuccess("smoke-ping", responses, payload => payload.ok === true);
  assertSuccess("smoke-led-on", responses, payload => payload.on === true && payload.source === "builtin-led");
  if (!deviceEvents.some(event => event.event === "button.pressed" && event.payload?.button === "A")) {
    throw new Error(`Arduino runtime did not forward serial events: ${JSON.stringify(deviceEvents)}`);
  }

  runtime.stop();
  await new Promise(resolve => setTimeout(resolve, 50));
  if (!fakeSerial.closed) {
    throw new Error("Arduino runtime did not close the serial transport");
  }
  for (const client of wss.clients) client.terminate();
  wss.close();
  await new Promise<void>(resolve => server.close(() => resolve()));

  console.log("Arduino device runtime smoke test passed");
}

function assertSuccess(id: string, responses: Map<string, any>, predicate: (payload: any) => boolean): void {
  const response = responses.get(id);
  if (response?.success !== true || !predicate(response.payload)) {
    throw new Error(`Smoke action ${id} failed: ${JSON.stringify(response)}`);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message())), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
