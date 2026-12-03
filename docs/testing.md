# Testing

From the repository root, install the dependencies described in [Application setup](setup.md). Choose a command based on what you changed.

| Change | Command | What it checks |
| --- | --- | --- |
| Backend, tools, providers or startup | `yarn test` | Builds the app and tests its registrations, routes, lifecycle and device assets. |
| HTTP behavior or migrations | `yarn test:integration` | Starts an isolated backend with SQLite and exercises the installed packages, including authentication, migration and approval flows. |
| API contracts | `yarn openapi:check` | Generates the combined specification, checks the app’s route contracts and lints the result. |
| Device launcher | `yarn smoke:device:pi` or `yarn smoke:device:arduino` | Exercises a virtual Pi or a simulated Arduino serial connection. |
| Firmware generation | `yarn test:firmware` | Generates both Arduino starter projects and checks that existing provisioning is preserved. |

These commands can run without a physical device or model-provider credentials. The [firmware guide](firmware-projects.md) covers compiling the generated sketches.

## Compose configuration

With Docker Compose v2 installed, run the checks for both development and self-hosted configurations:

```sh
node --test test/acceptance/development-compose.test.ts test/acceptance/self-hosted.test.ts
```

## Optional live media test

To exercise publishing, recording and snapshots, use a development backend with realtime media configured, a reachable LiveKit deployment, Docker, and a dedicated test account. Build the synthetic video publisher once:

```sh
docker build -t gaia-realtime-media-synthetic-publisher:local test/acceptance/realtime-media/fixtures/publisher
```

Set `GAIA_ACCEPTANCE_API_BASE` to the backend API URL (including `/api/v1`), `GAIA_ACCEPTANCE_ORIGIN` to an allowed frontend origin, and `GAIA_ACCEPTANCE_EMAIL` and `GAIA_ACCEPTANCE_PASSWORD` to the test account credentials. If the media services are on a Docker network, set `GAIA_ACCEPTANCE_PUBLISHER_NETWORK` to the network from which the publisher can reach them. Set `GAIA_ACCEPTANCE_SKIP_VISION=true` for a media-only run. Enabling vision can incur a provider charge.

Run `yarn test:acceptance:realtime-media`. It uses the WebSocket transport by default, enrolls a disposable device, and exercises the media session through cleanup.
