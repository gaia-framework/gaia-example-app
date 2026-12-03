# Connected devices

The app registers four enrollment choices in [backendOptions.ts](../src/backendOptions.ts). The [device launcher](../src/device-runtimes/runtimeRegistry.ts) runs the first three on a host. The standalone Wi-Fi sketch runs on the board.

| In Connected Devices | What to run |
| --- | --- |
| Raspberry Pi hardware | `--runtime pi` for virtual sensors on a computer or GPIO and cameras on a Pi |
| Linux computer agent | `--runtime linux` under a local OS account and [policy](linux-agent.md) |
| Arduino USB bridge | `--runtime arduino` on the computer attached to the board over USB |
| Arduino UNO R4 WiFi standalone | Generate and provision the [Wi-Fi firmware](firmware-projects.md) |

## Connect a virtual Pi

Complete [application setup](setup.md), build the app and start the backend. In a signed-in GAIA client, open **Connected Devices → Enroll Device**, select **Raspberry Pi hardware** and the WebSocket transport, and create a pairing code.

In a second terminal at the app root, run these Bash commands. The URL assumes the backend is running on this computer with its default port and API path. Substitute your HTTPS API URL if it runs elsewhere.

```bash
read -rsp 'Pairing code: ' PAIRING_CODE; echo
yarn device:enroll --runtime pi --instance demo-pi --code "$PAIRING_CODE" \
  --backend http://localhost:3001/api/v1
unset PAIRING_CODE
GAIA_PI_HARDWARE=virtual yarn device:start --runtime pi --instance demo-pi
```

Open the online device in **Connected Devices**. Expand **Available actions and events** to see **Read temperature**. In a chat, choose a model that can call device tools and enable `sensor_read_temperature`. Then ask GAIA to read the ambient temperature on this device. Include the device ID from enrollment if you have several Pis. The virtual Pi returns a simulated reading.

Stop the runtime with Ctrl+C. To reconnect, repeat the start command with the same instance. Enrollment stores the device credential under the current user's profile.

The backend exposes light, sensor, servo and camera actions to GAIA through [LightsTool](../src/tools/LightsTool.ts) and [PiTool](../src/tools/PiTool.ts). The Pi runtime advertises which actions its hardware supports. To exercise the launcher without a backend account or board, run `yarn smoke:device:pi` or `yarn smoke:device:arduino`.

## Other device setups

- To connect through a broker, follow [Connect a virtual Pi over MQTT](pi-mqtt-quickstart.md).
- For a physical Pi, use the [Pi hardware quickstart](https://github.com/gaia-framework/gaia-device-runtimes/blob/HEAD/docs/raspberry-pi-runtime-quickstart.md) for wiring and drivers. Use this checkout's `yarn device:start --runtime pi` when running the app's launcher. Its [Pi service wrapper](../scripts/install-pi-systemd.sh) points the runtime installer at this checkout.
- For an Arduino connected by USB, see the [serial bridge guide](https://github.com/gaia-framework/gaia-device-runtimes/blob/HEAD/docs/arduino-runtime.md). This app can [generate the matching firmware](firmware-projects.md).
- For custom device integrations, see the [Framework consumer guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/using-gaia/connected-devices-in-your-app.mdx).
