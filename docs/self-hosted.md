# Self-host the example app

The [single-host Compose stack](../infra/compose/self-hosted/compose.yaml) serves the GAIA chat frontend and this app’s backend together at `http://localhost:3000`. PostgreSQL and Redis run on its private network. For a backend on your development machine, use the [development guide](setup.md).

## First start

1. Install Node 24 and Docker with Compose v2. Have a compatible GAIA chat frontend image available locally. Pull the image by its published tag or digest, or load an image archive with `docker image load -i frontend.tar`.
2. From this repository, run the launcher and enter the initial owner email:

   ```sh
   node scripts/self-host.ts init
   ```

   It creates `~/.gaia/example-app/` with a private `.env`, `backend.env`, and `config.production.local.yaml`. Set `GAIA_HOST_DIR` before initialization to use a different installation directory. For noninteractive initialization, supply `GAIA_OWNER_EMAIL` in the environment.
3. In the installation’s `.env`, set `GAIA_FRONTEND_IMAGE` to the exact tag or digest of the image you loaded. In `backend.env`, set `OPENAI_API_KEY` for OpenAI chat or add these two lines for the built-in [approval demo](extending-the-app.md#try-the-approval-demo):

   ```dotenv
   OPENAI_LLM_PROVIDER_ENABLED=false
   DEFAULT_MODEL=example-provider/approval-demo
   ```

4. If you use a restrictive umask such as `077`, [check the two files mounted from the checkout](#restrictive-checkouts) before starting PostgreSQL and Nginx. Confirm the build has access to the [pinned npm dependencies](setup.md#install-dependencies) or [local package archives](#building-with-local-package-archives), then start the stack:

   ```sh
   node scripts/self-host.ts up
   ```

   The launcher builds the backend image if needed, waits for PostgreSQL and Redis, applies migrations, and starts the app.
5. Open [GAIA chat](http://localhost:3000) and sign in with the email and generated password from `backend.env`. After the first successful sign-in, remove both `INITIAL_OWNER_*` lines there and run `up` again.

The frontend port binds to loopback. To use a different local port, set `GAIA_WEB_PORT`, `GAIA_WEB_ORIGIN`, and `GAIA_API_ORIGIN` together in the private `.env`. For public HTTPS hosting, see the [Framework self-hosting guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/deployment/self-hosted.md).

### Restrictive checkouts

Compose mounts two public files directly from the checkout. On hosts that preserve Linux file ownership, a checkout made with `umask 077` can prevent PostgreSQL or Nginx from reading them. Before first startup, run the following command from the repository root. Repeat it when Git replaces either file.

```sh
chmod a+r infra/compose/self-hosted/initialize-db.sql infra/compose/self-hosted/backend-upstream.conf
```

Keep the installation directory, credentials and keys private. The initializer sets the read permissions of the new empty backend overlay separately and leaves existing operator settings alone.

## Building with local package archives

When an npm dependency is unavailable, the container build accepts a directory of package tarballs. Set `GAIA_PACKAGE_DIR` in your shell to its absolute path before running the launcher’s `build` or `up` command. The directory must contain **all** direct `@gaia-framework/*` dependencies of this app plus the required and optional GAIA dependencies of those packages. Each archive must be named after its unscoped package, such as `backend-core.tgz` or `arduino-serial-runtime.tgz`. The [installer](../scripts/install-container-deps.ts) checks names and reports missing archives. Third-party dependencies still come from the registry.

With a complete published package set, leave `GAIA_PACKAGE_DIR` unset to build using the checked-in lockfile.

## Manage the installation

| Task | Command |
| --- | --- |
| Check running services | `node scripts/self-host.ts ps` |
| Stop and retain data | `node scripts/self-host.ts stop` |
| Start again or apply configuration changes | `node scripts/self-host.ts up` |
| Deploy local code changes | `node scripts/self-host.ts build`, then `node scripts/self-host.ts up` |

Use the same host directory and Compose project name on every run. Back up the installation directory (including signing and encryption keys) and the persistent volumes. PostgreSQL uses `pgdata`, Redis uses `redis-data`, and original attachments live in `backend-data` under `/app/data/blobs`. Restore the original private settings with the corresponding volumes.

For an interrupted **first** initialization with only `backend.env` and no initialized database volumes, run `node infra/compose/self-hosted/init.ts --resume /path/to/installation` from this repo. For a previously running installation with a missing `.env`, restore the original from backup.

## Build the backend image for your own platform

Build from the repository root with Docker BuildKit. Docker selects the native Linux architecture by default. The same command works on AMD64 hosts and on ARM64 hosts such as Apple silicon Macs running Docker Desktop.

```sh
docker build -t gaia-example-backend:local .
docker image inspect gaia-example-backend:local --format '{{.Os}}/{{.Architecture}}'
```

The [Dockerfile](../Dockerfile) uses Framework 1.9.0. On AMD64 it pulls the base image by digest. On ARM64 it builds the base locally from the [same release’s recipe](https://github.com/gaia-framework/gaia-framework/blob/2ced70243d724969b40666a38813cd4be49566e4/docker/Dockerfile.base), since the published 1.9.0 base only contains AMD64. The first ARM64 build can take longer. Both paths supply Node, Chromium, Deno, FFmpeg and yt-dlp. Native dependencies compile for the target architecture on Debian Bookworm. The backend runs as UID/GID 10001 on port 3001.

To target another architecture, add `--platform linux/arm64` or `--platform linux/amd64` to `docker build`. Cross-builds need a builder with emulation or native workers for the requested platform. Check the frontend image separately with `docker buildx imagetools inspect <frontend-image>`. For an ARM64 stack, use an ARM64-compatible frontend or build it from the Framework checkout.

You can override the base with `--build-arg BASE_IMAGE=<reference>` or set `GAIA_BASE_IMAGE` for the self-hosting launcher. Use a compatible base that supports every target you build. The Docker Hub mirror `docker.io/gaiaframework/base:1.9.0@sha256:7add340952e5b159315526e74a4df42c5f7960f5256711dcfad9b9d3e2361c5c` is AMD64 only. Leave the override unset to use the automatic selection. For local package archives, add `--build-context "gaia-packages=$GAIA_PACKAGE_DIR"`.

Supply the backend environment and database connection, mount deployment-specific YAML at `/app/config.production.local.yaml`, and provide writable persistent storage at `/app/data` for local files. Check `/health/ready` after startup. The default `/api/v1/custom-router/bar` route returns `{"message":"Bar endpoint"}` and verifies that this app’s router is loaded.

## Publish your customized app

This repository builds and tests images without signing in to a registry or pushing tags. GitHub Releases provide the source code. To distribute your own app, sign in to your registry and choose an image name and version you control. Use a Buildx builder that supports both platforms, such as a Docker Desktop builder with emulation enabled.

```sh
IMAGE=registry.example.com/team/my-gaia-app:1.0.0
docker buildx build --platform linux/amd64,linux/arm64 --tag "$IMAGE" --push .
docker buildx imagetools inspect "$IMAGE"
```

Confirm both Linux platforms are present. Pin the resulting index digest in deployments so each host can pull the matching image. Keep credentials, signing keys and private settings outside the image and supply them at runtime.

## Kubernetes

Build the image for the cluster architecture and select its immutable tag or digest in the [Framework backend chart](https://github.com/gaia-framework/gaia-framework/tree/HEAD/charts/gaia-backend). For a separate combined worker, layer the chart’s distributed values, [this app’s entrypoint overrides](../infra/helm/values-entrypoints.yaml), and your deployment values in that order. The worker must load this app’s registrations from `/app/build/workers/index.js`; migrations and the API must use the same database and application configuration. See the [Framework Kubernetes guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/deployment/kubernetes.md) for chart installation and operations.
