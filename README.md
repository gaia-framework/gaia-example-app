# GAIA Example App

[![CI](https://github.com/gaia-framework/gaia-example-app/actions/workflows/build.yaml/badge.svg?branch=main)](https://github.com/gaia-framework/gaia-example-app/actions/workflows/build.yaml) [![SonarQube Cloud Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=gaia-framework_gaia-example-app&metric=alert_status)](https://sonarcloud.io/dashboard?id=gaia-framework_gaia-example-app)

A runnable TypeScript backend built with GAIA Framework. Use it to add a tool, mount an HTTP route or register a model provider in an application outside the Framework repository. The included approval demo runs locally without a model API key or device hardware.

## Run the example

| What you want to run | Start here |
| --- | --- |
| Backend on your computer with Node 24 and SQLite | [Local development](docs/setup.md) |
| Backend and PostgreSQL in Docker, with optional chat and admin frontends | [Development Compose](docs/setup.md#run-the-root-development-compose-stack) |
| Chat frontend, backend, PostgreSQL and Redis together on one host | [Self-hosting](docs/self-hosted.md#first-start) |

For a fresh checkout, follow the [dependency installation steps](docs/setup.md#install-dependencies).

The Example App ships as source through GitHub Releases. [Build your own backend image](docs/self-hosted.md#build-the-backend-image-for-your-own-platform) for Linux AMD64 or ARM64, including Apple silicon. CI tests both architectures without publishing an image. You can also [publish a customized build to your own registry](docs/self-hosted.md#publish-your-customized-app).

With a development backend running, open [the example route](http://localhost:3001/api/v1/custom-router/bar). It returns `{"message":"Bar endpoint"}`. To try the same backend from chat, connect a GAIA frontend, choose the example provider and follow the [approval demo](docs/extending-the-app.md#try-the-approval-demo).

## Build with a coding agent

The [build-gaia-app skill](https://github.com/gaia-framework/gaia-framework/blob/HEAD/.agents/skills/build-gaia-app/SKILL.md) guides a coding agent through creating or extending a GAIA backend and verifying a custom tool's result.

From the root of this example or your own app, copy the skill from a Framework checkout at `../gaia-framework`.

```sh
node -e "require('node:fs').cpSync('../gaia-framework/.agents/skills/build-gaia-app', '.agents/skills/build-gaia-app', { recursive: true })"
```

Open Codex in the app repository and ask, “Use `$build-gaia-app` to add a read-only support-hours tool and verify the hours it returns.”

## Explore the code

| Example | Where to look |
| --- | --- |
| Register tools and model providers | [Application registrations](src/backendOptions.ts) and [extension guide](docs/extending-the-app.md) |
| Serve a custom route and describe it in OpenAPI | [Router registration](src/routers/registerRouters.ts) and [OpenAPI guide](docs/openapi.md) |
| Add an application database migration | [Inventory migration](src/migrations/20261125000100_create_example_inventory_items.ts) |
| Observe application data from chat or a watcher | [Inventory tool](src/tools/inventory.ts) reads an existing SKU using the same registration in the API and workers. |
| Connect a Linux agent, Raspberry Pi or Arduino | [Connected devices](docs/connected-devices.md) |
| Run the tests for an installed example | [Testing](docs/testing.md) |

The [documentation index](docs/README.md) covers this app. See [GAIA Framework](https://github.com/gaia-framework/gaia-framework) for the backend and client implementations, and [GAIA Device Runtimes](https://github.com/gaia-framework/gaia-device-runtimes) for the Pi and Arduino runtime packages.

## Releases

This example has its own version in `package.json`. To publish a stable GitHub Release, a maintainer merges the version change to `main`, pushes the matching `vMAJOR.MINOR.PATCH` tag, then runs the **Release** workflow from protected `main` with that tag. The workflow checks that the tag belongs to the branch history and matches the app version.

For private vulnerability reports, follow the [security policy](SECURITY.md).
