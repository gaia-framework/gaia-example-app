# Generate Arduino firmware

The example app uses its pinned `@gaia-framework/device-runtime-cli` to generate two Arduino projects. The Wi-Fi sketch connects directly to GAIA. The serial sketch communicates with the app's Arduino bridge over USB.

After [installing the app dependencies](setup.md), run these commands from the repo root:

```bash
yarn device:firmware:targets
yarn device:firmware:init --target uno-r4-wifi --name workbench-uno --out ./out/firmware/workbench-uno
yarn device:firmware:init --target uno-r4-serial --name workbench-uno-serial --out ./out/firmware/workbench-uno-serial
yarn test:firmware
```

The projects are written under the Git-ignored `out/firmware/`. The test verifies the generated layout and that regenerating a Wi-Fi project preserves an existing `gaia_config.h`. Keep a separate copy of any sketch or SDK edits before regenerating.

## Compile without a board

The [Firmware workflow](../.github/workflows/firmware.yaml) pins Arduino CLI, the board core and ArduinoJson. With the same Arduino CLI installed, run the following in Bash:

```bash
arduino-cli core update-index
arduino-cli core install arduino:renesas_uno@1.6.0
arduino-cli lib install ArduinoJson@6.21.5
project=./out/firmware/workbench-uno
if [ ! -e "$project/gaia_config.h" ]; then
  cp "$project/gaia_config.example.h" "$project/gaia_config.h"
fi
arduino-cli compile --fqbn arduino:renesas_uno:unor4wifi "$project"
arduino-cli compile --fqbn arduino:renesas_uno:unor4wifi ./out/firmware/workbench-uno-serial
```

The sample header suffices for compilation. To run a board, use the [Wi-Fi provisioning guide](https://github.com/gaia-framework/gaia-device-runtimes/blob/HEAD/docs/embedded-arduino-wifi.md) or the [USB serial bridge guide](https://github.com/gaia-framework/gaia-device-runtimes/blob/HEAD/docs/arduino-runtime.md). Keep the provisioned `gaia_config.h` private.
