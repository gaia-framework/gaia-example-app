export const CONNECTED_DEVICE_ID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export const connectedDeviceIdParameter = {
  type: "string" as const,
  pattern: CONNECTED_DEVICE_ID_PATTERN,
  description: "Optional exact UUID from connected_device_list_devices.devices[].deviceId. Omit it when exactly one eligible device is online; never pass a label or device name.",
};
