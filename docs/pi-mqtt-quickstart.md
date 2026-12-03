# Connect a virtual Pi over MQTT

Use the app's launcher to enroll a virtual Pi, send an action through a broker and read the result in GAIA. You need a running [example backend](setup.md), a signed-in GAIA client and an MQTT 5 broker that GAIA can use to provision device credentials.

## Configure the backend

The example app's Compose file starts the backend and database. For a local broker, follow the [Framework Mosquitto quickstart](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/using-gaia/mqtt-connected-devices.mdx#local-mosquitto-quickstart). Run its broker Compose commands **in the Framework checkout**.

1. Merge [the MQTT settings](config/device-services.yaml) into the example app's private `config.local.yaml`. Keep other existing settings. Set `CONNECTED_DEVICE_MQTT_ENABLED=true` in the backend environment.
2. Set the internal broker URL to an address the backend can reach. Set the public broker URL to an address the **device** can reach. For a native backend and a virtual Pi on the same development computer, the local Framework broker exposes `mqtt://127.0.0.1:1883`. A physical Pi needs a reachable broker hostname and a TLS listener whose certificate matches it.
3. Supply the gateway and Dynamic Security admin usernames and passwords configured for the broker. Restart the example backend. Standalone mode runs the gateway in the backend process. In a distributed deployment, use the app's `yarn worker:connected-device-mqtt` entry point and the deployment's shared configuration.

For a containerized backend, mount the private config into the backend's configuration directory and pass the environment variables into the container. Loopback inside the container refers to the container itself. For Azure Event Grid, use the [Framework provider guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/using-gaia/azure-event-grid-mqtt.mdx) in place of the Mosquitto settings.

## Enroll and connect

In **Connected Devices → Enroll Device**, select **Raspberry Pi hardware** and **Generic MQTT** for Mosquitto, then create a pairing code. If you also use WebSocket, keep its enrollment and use a separate MQTT instance.

Run these Bash commands from the built example-app checkout on the device host. Set `GAIA_API_BASE` to the backend API URL reachable from that host.

```bash
export GAIA_API_BASE=http://localhost:3001/api/v1
read -rsp 'MQTT pairing code: ' PAIRING_CODE; echo
yarn device:enroll --runtime pi --transport mqtt --instance demo-pi-mqtt \
  --backend "$GAIA_API_BASE" --code "$PAIRING_CODE"
unset PAIRING_CODE
GAIA_PI_HARDWARE=virtual yarn device:start --runtime pi --transport mqtt --instance demo-pi-mqtt
```

Find the online MQTT device in **Connected Devices**. Expand **Available actions and events** to see **Read temperature**. In a chat, choose a model that can call device tools and enable `sensor_read_temperature`. Then ask GAIA to read the ambient temperature on the device ID printed during enrollment. A simulated reading and a succeeded temperature command under **Connected Devices → Commands** confirm the round trip.

If enrollment succeeds but the device stays offline, check broker reachability and certificate trust from the device host, then check the gateway connection. Enrollment uses the backend API. The device connects separately to the broker.

Stop with Ctrl+C and reuse the start command to reconnect. For real GPIO, follow the [device runtime hardware guide](https://github.com/gaia-framework/gaia-device-runtimes/blob/HEAD/docs/raspberry-pi-runtime-quickstart.md) and use the enrolled MQTT instance when starting the runtime.
