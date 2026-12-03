import assert from "node:assert/strict";
import test from "node:test";
import { arduinoSerialRuntime } from "@gaia-framework/arduino-serial-runtime";
import { raspberryPiRuntime } from "@gaia-framework/raspberry-pi-runtime";
import { deviceRuntimes } from "./runtimeRegistry.js";

test("composes the app registry from official runtime packages", () => {
  assert.deepEqual(Object.keys(deviceRuntimes).sort(), ["arduino", "linux", "pi"]);
  assert.equal(deviceRuntimes.arduino, arduinoSerialRuntime);
  assert.equal(deviceRuntimes.pi, raspberryPiRuntime);
  assert.equal(deviceRuntimes.linux.defaultDeviceKind, "linux_agent");
  assert.equal(deviceRuntimes.linux.displayName, "Linux computer agent");
  assert.equal(deviceRuntimes.pi.displayName, "Raspberry Pi hardware");
  assert.equal(deviceRuntimes.pi.defaultDeviceKind, "raspberry_pi");
  assert.equal(deviceRuntimes.pi.defaultDeviceName, "Raspberry Pi hardware");
  assert.equal(deviceRuntimes.pi.defaultLabel, "Raspberry Pi hardware device runtime");
  assert.deepEqual(deviceRuntimes.pi.supportedTransports, ["local_agent_websocket", "mqtt"]);
  assert.equal(deviceRuntimes.arduino.defaultDeviceKind, "arduino_serial_controller");
  assert.equal(deviceRuntimes.arduino.defaultDeviceName, "Workbench Arduino Controller");
  assert.equal(deviceRuntimes.arduino.defaultLabel, "Workbench Arduino Controller device runtime");
  assert.equal(typeof deviceRuntimes.linux.validate, "function");
});
