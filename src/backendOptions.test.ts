import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { load } from "js-yaml";
import { arduinoSerialRuntime } from "@gaia-framework/arduino-serial-runtime";
import { raspberryPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { createBackendOptions } from "./backendOptions.js";

test("shared backend options keep API and worker extensions aligned", () => {
  const options = createBackendOptions();

  assert.deepEqual(options.deviceRuntimes?.map(runtime => runtime.name), [
    "pi",
    "linux",
    "arduino",
    "arduino-uno-r4-wifi",
  ]);
  assert.deepEqual(options.deviceRuntimes?.slice(0, 2).map(runtime => ({
    displayName: runtime.displayName,
    description: runtime.description,
    supportedTransports: runtime.supportedTransports,
  })), [
    {
      displayName: "Raspberry Pi hardware",
      description: "GPIO, camera, sensors, and servo actions on physical or virtual Pi environments.",
      supportedTransports: ["local_agent_websocket", "mqtt"],
    },
    {
      displayName: "Linux computer agent",
      description: "Files, shell, OS inspection, screenshots, mouse, and keyboard on Linux desktops, servers, VMs, or Raspberry Pi.",
      supportedTransports: ["local_agent_websocket", "mqtt"],
    },
  ]);
  const piCatalog = options.deviceRuntimes?.find(runtime => runtime.name === "pi");
  const arduinoCatalog = options.deviceRuntimes?.find(runtime => runtime.name === "arduino");
  assert.equal(piCatalog?.defaultDeviceKind, raspberryPiRuntime.defaultDeviceKind);
  assert.deepEqual(piCatalog?.supportedTransports, raspberryPiRuntime.supportedTransports);
  assert.equal(piCatalog?.defaultLabel, "Raspberry Pi hardware");
  assert.equal(arduinoCatalog?.defaultDeviceKind, arduinoSerialRuntime.defaultDeviceKind);
  assert.equal(arduinoCatalog?.transport, "usb_serial_bridge");
  assert.equal(arduinoCatalog?.defaultLabel, "Workbench Arduino Controller");
  assert.deepEqual(options.llmProviderFactories?.map(factory => factory.id), ["example-provider"]);
  assert.equal(options.tools?.length, 4);
});

test("MCP templates contain only the shared Microsoft Learn server", () => {
  const templates = new URL("../.gaia/", import.meta.url);
  const yaml = load(readFileSync(new URL("mcp.example.yaml", templates), "utf8"));
  const json = JSON.parse(readFileSync(new URL("mcp.example.json", templates), "utf8"));
  assert.deepEqual(yaml, json);

  assert.deepEqual(Object.keys(json.servers), ["microsoft-learn"]);
  assert.equal(json.servers["microsoft-learn"].type, "http");
  assert.equal(json.servers["microsoft-learn"].enabled, true);
  assert.equal(json.servers["microsoft-learn"].url, "https://learn.microsoft.com/api/mcp");
  assert.equal(createBackendOptions().mcpServers, undefined);
});
