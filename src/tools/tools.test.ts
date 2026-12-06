import assert from "node:assert/strict";
import test from "node:test";
import type {
  ConnectedDeviceActionInvokeRequest,
  ConnectedDeviceActionsService,
  ToolExecutionContext,
} from "@gaia-framework/backend-core";
import {
  approvalRequiredSendDemoMessageSchema,
  sendDemoMessage,
  sendDemoMessageApproval,
  sendDemoMessageArgumentDisplay,
} from "./approvalDemoTool.js";
import { PiTool, createCameraCapturePayload } from "./PiTool.js";
import { LightsTool } from "./LightsTool.js";
import { CONNECTED_DEVICE_ID_PATTERN } from "./connectedDeviceSchema.js";
import knex from "knex";
import { inventorySchemas, readInventoryItem } from "./inventory.js";
import { up as createInventoryTable } from "../migrations/20261125000100_create_example_inventory_items.js";
import { toolSpec } from "./tools.js";

test("an ordinary registered inventory function reads the app table and distinguishes a missing SKU from zero stock", async () => {
  const entry = toolSpec.functions.find(fn => fn.schema.name === "get_inventory_level");
  assert.equal(entry?.schema, inventorySchemas.get_inventory_level);
  const database = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

  try {
    await createInventoryTable(database);
    await database("example_inventory_items").insert({ sku: "SKU-42", name: "Sensor", quantity: 0 });

    assert.deepEqual(await readInventoryItem(database, "SKU-42"), { sku: "SKU-42", name: "Sensor", quantity: 0 });
    await assert.rejects(readInventoryItem(database, "unknown"), /does not exist/);
  } finally {
    await database.destroy();
  }
});

test("external message tool declares an always-on approval policy and collapses only its body", () => {
  assert.deepEqual(sendDemoMessageApproval, {
    mode: "always",
    approvalCategory: "external_action",
    summary: "Send this demonstration message",
  });
  assert.deepEqual(sendDemoMessageArgumentDisplay, {
    fields: {
      body: { collapsed: true, label: "Message body" },
    },
  });
  assert.deepEqual(approvalRequiredSendDemoMessageSchema.parameters.required, ["recipient", "body"]);
  assert.equal(approvalRequiredSendDemoMessageSchema.parameters.additionalProperties, false);
});

test("external message handler is deterministic, bounded, and does not echo the body", async () => {
  const first = await sendDemoMessage({
    recipient: "demo@example.test",
    body: "Approval-aware hello",
  });
  const second = await sendDemoMessage({
    recipient: "demo@example.test",
    body: "Approval-aware hello",
  });
  assert.deepEqual(first, second);
  assert.deepEqual(first, {
    accepted: true,
    recipient: "demo@example.test",
    receiptId: first.receiptId,
  });
  assert.match(first.receiptId, /^demo-[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(first).includes("Approval-aware hello"), false);
});

test("Pi camera tool exposes bounded optional capture dimensions", () => {
  const camera = new PiTool().getFunctions().find(spec => spec.schema.name === "camera_capture_snapshot");
  assert.ok(camera);
  assert.ok(camera.schema.parameters);
  const parameters = camera.schema.parameters;
  assert.deepEqual(parameters.properties.width, {
    type: "integer",
    description: "Requested image width in pixels. Defaults to 1280.",
    minimum: 320,
    maximum: 4056,
  });
  assert.deepEqual(parameters.properties.height, {
    type: "integer",
    description: "Requested image height in pixels. Defaults to 720.",
    minimum: 240,
    maximum: 3040,
  });
  assert.equal(parameters.properties.deviceId.pattern, CONNECTED_DEVICE_ID_PATTERN);
  assert.match(parameters.properties.deviceId.description ?? "", /never pass a label/i);
  assert.deepEqual(createCameraCapturePayload({
    width: 4056,
    height: 3040,
    deviceId: "device-id",
  }), {
    width: 4056,
    height: 3040,
  });
  assert.deepEqual(createCameraCapturePayload({ deviceId: "device-id" }), {});
});

test("semantic connected-device tools require UUID-shaped explicit targets", () => {
  const lights = new LightsTool().getFunctions().find(spec => spec.schema.name === "lights_turn_on");
  assert.ok(lights?.schema.parameters);
  assert.equal(lights.schema.parameters.properties.deviceId.pattern, CONNECTED_DEVICE_ID_PATTERN);
});

test("Pi camera actions forward the run cancellation signal to the connected device", async () => {
  const invocations: Array<{ userId: string; request: ConnectedDeviceActionInvokeRequest }> = [];
  const connectedDeviceActions: ConnectedDeviceActionsService = {
    async invoke<T = unknown>(userId: string, request: ConnectedDeviceActionInvokeRequest): Promise<T> {
      invocations.push({ userId, request });
      return { ok: true } as T;
    },
  };
  const camera = new PiTool(connectedDeviceActions).getFunctions()
    .find(spec => spec.schema.name === "camera_capture_snapshot");
  const abortController = new AbortController();
  const context: ToolExecutionContext = {
    userId: "user-id",
    runId: "run-id",
    abortSignal: abortController.signal,
  };

  assert.ok(camera);
  await camera.handler({ deviceId: "device-id" }, "user-id", "conversation-id", context);

  assert.equal(invocations.length, 1);
  assert.equal(invocations[0]?.userId, "user-id");
  assert.equal(invocations[0]?.request.signal, abortController.signal);
});

test("light actions forward the run cancellation signal to the connected device", async () => {
  const invocations: Array<{ userId: string; request: ConnectedDeviceActionInvokeRequest }> = [];
  const connectedDeviceActions: ConnectedDeviceActionsService = {
    async invoke<T = unknown>(userId: string, request: ConnectedDeviceActionInvokeRequest): Promise<T> {
      invocations.push({ userId, request });
      return { ok: true } as T;
    },
  };
  const turnOff = new LightsTool(connectedDeviceActions).getFunctions()
    .find(spec => spec.schema.name === "lights_turn_off");
  const abortController = new AbortController();
  const context: ToolExecutionContext = {
    userId: "user-id",
    runId: "run-id",
    abortSignal: abortController.signal,
  };

  assert.ok(turnOff);
  await turnOff.handler({ zone: "workbench", deviceId: "device-id" }, "user-id", "conversation-id", context);

  assert.equal(invocations.length, 1);
  assert.equal(invocations[0]?.userId, "user-id");
  assert.equal(invocations[0]?.request.signal, abortController.signal);
});
