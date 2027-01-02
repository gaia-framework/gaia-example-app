# Run the development backend

Run commands from the repository root. Use Node 24 (the tested version is in [`.nvmrc`](../.nvmrc)). The native setup uses SQLite and local files. The root Compose setup uses PostgreSQL and persistent Docker volumes.

## Install dependencies

The default install fetches the Arduino and Raspberry Pi runtimes from public npm at the versions pinned in [package.json](../package.json).

For native development, run the [bundled Yarn 4.12.0 release](../.yarn/releases) directly with Node:

```sh
node .yarn/releases/yarn-4.12.0.cjs install --immutable
node .yarn/releases/yarn-4.12.0.cjs build
```

In this checkout, you can use `node .yarn/releases/yarn-4.12.0.cjs` wherever the guide shows `yarn`. If you prefer the shorter commands, run `corepack enable` once with Corepack installed.

To use local runtime packages, create a `.data/packages/` directory in a separate checkout of this example. From the root of a compatible [GAIA Device Runtimes](https://github.com/gaia-framework/gaia-device-runtimes) checkout, install, build and pack the two workspaces. Replace the output paths with absolute paths to the directory you just created:

```sh
yarn install --immutable
yarn workspace @gaia-framework/arduino-serial-runtime build
yarn workspace @gaia-framework/raspberry-pi-runtime build
yarn workspace @gaia-framework/arduino-serial-runtime pack --out "/path/to/example-app/.data/packages/arduino-serial-runtime.tgz"
yarn workspace @gaia-framework/raspberry-pi-runtime pack --out "/path/to/example-app/.data/packages/raspberry-pi-runtime.tgz"
```

In the example checkout, set these two entries under `dependencies` in `package.json`. Keep the other entries as they are.

| Dependency | Local value |
| --- | --- |
| `@gaia-framework/arduino-serial-runtime` | `file:./.data/packages/arduino-serial-runtime.tgz` |
| `@gaia-framework/raspberry-pi-runtime` | `file:./.data/packages/raspberry-pi-runtime.tgz` |

Run `yarn install` to resolve the two local archives and update the lockfile in that checkout, then `yarn build`. Keep the local paths and lockfile changes in that checkout. Container builds use a [separate archive option](self-hosted.md#building-with-local-package-archives).

## Configure and start the backend

1. On first start, generate the signing keys and initial owner credentials. Use your own email address:

   ```sh
   node infra/compose/self-hosted/init.ts dev@example.test .data/local
   ```

2. For a fresh checkout, copy `.data/local/backend.env` to `.env` in the repository root. In that file, change the existing `BLOB_STORAGE_FILESYSTEM_ROOT` value to `./data/blobs`, then **add** a new line with `JWT_ISSUER=http://localhost:3001`. The initializer leaves the issuer for you to set. If you already have a working `.env`, keep it. The keys must stay the same across restarts.
3. Choose a model. For the included local demo, add these two lines to `.env`:

   ```dotenv
   OPENAI_LLM_PROVIDER_ENABLED=false
   DEFAULT_MODEL=example-provider/approval-demo
   ```

   For OpenAI chat, leave the OpenAI provider enabled, set `OPENAI_API_KEY` in `.env`, and use a `DEFAULT_MODEL` supported by your account. The default is set in [config.yaml](../config.yaml).
   For a different provider, set `OPENAI_LLM_PROVIDER_ENABLED=false` if you do not use OpenAI. Enable the provider and put its key in the private environment file. Select an available model ID from the authenticated `GET /api/v1/models` catalog as `DEFAULT_MODEL`. Availability depends on your account.

   | Provider | Enable with | Key |
   | --- | --- | --- |
   | Z.ai (GLM 5.4) | `Z_AI_LLM_PROVIDER_ENABLED=true` | `Z_AI_API_KEY` |
   | Silk Compute | `SILK_COMPUTE_LLM_PROVIDER_ENABLED=true` | `SILK_COMPUTE_API_KEY` |
   | Abliteration AI (including Arlen-1 on eligible projects) | `ABLITERATION_AI_LLM_PROVIDER_ENABLED=true` | `ABLITERATION_AI_API_KEY` |

4. Start the backend on loopback:

   ```sh
   yarn start:proxy
   ```

   Open [readiness](http://localhost:3001/health/ready), then [the example route](http://localhost:3001/api/v1/custom-router/bar). The route returns `{"message":"Bar endpoint"}`. To use chat, point a compatible frontend at this API and sign in with the initial owner credentials. Once the owner can sign in, remove the two `INITIAL_OWNER_*` entries from the active `.env` and restart the backend.

### Data and configuration

| Setting | Native backend | Root development Compose |
| --- | --- | --- |
| Default database | SQLite at `data/gaia.sqlite` | PostgreSQL at `db:5432`, persisted in `pgdata` |
| Custom SQLite filename | `SQLITE_FILENAME=workshop.sqlite` resolves to `data/workshop.sqlite`. Use an absolute path for a file elsewhere. | Set `DATABASE_TYPE=sqlite` and use `/app/data/gaia.sqlite` or another filename under the mounted `/app/data`. |
| Original attachments | `./data/blobs` | `/app/data/blobs` in the `backend-data` volume |

The standalone backend applies pending migrations at startup, including the [example inventory migration](../src/migrations/20261125000100_create_example_inventory_items.ts). To apply them separately, build first, set `DATABASE_MIGRATIONS_MODE=auto` and run `yarn dotenv --no-expand -e .env -- gaia-backend migrate` against the same database.

Use `config.local.yaml` for machine-specific YAML overrides. See [Framework configuration](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/core-concepts/config.md) for file loading and environment substitution.

### Inspect conversations and runs

Apply the Framework migrations before upgrading separately managed API and worker processes.
In chat, choose **Inspect conversation** to compare turns or **Inspect run** to open a single timeline.
Owners can inspect retained records without an external telemetry service.
Set `RUN_DIAGNOSTICS_ENABLED=false` to stop collecting extra timing intervals and configuration revisions,
or `RUN_FEEDBACK_ENABLED=false` to disable ratings for completed runs.

Client timing reports default to off. To sample 10% of eligible client measurements, configure an
OpenTelemetry collector, enable `OTEL_ENABLED` and set `RUN_CLIENT_SAMPLE_RATE=0.1`.
Leave `observability.mediaGenerationEstimates` empty unless you have deployment-specific rates.
See [metrics and cost estimates](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/using-gaia/metrics.md).

### GAIA Code sessions

This example leaves Code sessions off. Even after sign-in, a request to
`GET /api/v1/code/capabilities` returns 404 with the default setup. Installing
the backend package or setting `GAIA_CODE_CONFIG` alone does not grant access to a repository.

For a combined host, follow the [Framework startup example](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/apps/backend/src/start.ts).
Pass the configured builder and the path to your private configuration file to
`enableCodeSessions` before starting the server, then start the returned automation
with the running server. Keep the configuration outside source control. Review
[repository grants and host options](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/using-gaia/gaia-code/server.md)
before enabling a checkout. [The client walkthrough](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/using-gaia/gaia-code/overview.md)
shows how to pair a client and start the first task.

If you run Code tasks on a Local Agent, upgrade the server and agent together
before pulling from GitHub or pushing reviewed changes. Both ends need the
Framework 1.20.0 transfer protocol to exchange Git data.

For trusted device sign-in and failure recovery, use Framework 1.21.0 with an updated
GAIA Code client. Review the device trust policy before allowing a device to stay
signed in until removed. Temporary pairing remains available.

### Interactive answers and Desk

The standard Framework app registers `present_ui` itself. This example uses the published backend package
and a separate set of tools. To offer [interactive answers](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/guides/interactive-answers.md),
include the [versioned tool implementation](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/apps/backend/src/interactiveAnswers.ts)
in your app and add `...interactiveAnswerTools()` to the tools array in [createBackendOptions](../src/backendOptions.ts).
Uncomment the `interactiveAnswers` block in `config.yaml`, then rebuild the API and workers.
Users start with the tool off and can choose **On request** or **Automatic** under **Settings â†’ Tools â†’ Interactive answers**.

All six [Desk write permissions](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/integrations.md)
default to off. Configure a shared `INTEGRATION_OAUTH_TOKEN_ENCRYPTION_KEY` and follow the
[Google Workspace](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/deployment/google-workspace.md) or
[Microsoft](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/deployment/microsoft-workspace.md)
setup guide before connecting an account. For proposals in chat or voice, enable `INTEGRATIONS_TOOL_ENABLED`
and select the required tools. Review and approve the proposed action on screen.
To allow saving reviewed mail drafts,
set `DESK_MAIL_DRAFTS_ENABLED=true` and leave `DESK_MAIL_SEND_ENABLED=false` to keep sending disabled in Desk.
Apply the same settings to each API replica.

### Agent Teams and conversation history

Apply the database migrations before upgrading the API and workers. Keep their settings aligned.
[Agent Teams](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/agent-teams.md)
and peer messages start disabled. To offer reviewed assignments, set `AGENT_TEAMS_ENABLED=true`
and keep `SUBAGENTS_ENABLED=true`. Use a tool-capable model with approval continuation and
bounded subagent execution. The offline approval demo tests recovery and cannot run a team.

Set `AGENT_TEAM_MESSAGING_ENABLED=true` separately to permit notes between eligible tasks.
Check `GET /api/v1/agent-teams` after signing in to verify the active limits. Change the graph
limits under `runs.subagents.teams` in [config.yaml](../config.yaml). The default
`AGENT_TEAM_MAX_NOTES=128` counts recipient copies in a Run. For a finite request budget,
set `AGENT_TEAM_LEAD_REQUEST_RESERVE` to hold back requests for the lead to review results
and prepare the answer. It defaults to zero. Set it below the total request budget
so workers can still run. The concurrent worker
and total worker limits still apply. Use **Inspect run** on the lead to see the workers,
reviews and usage.

[Chat navigation](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/conversation-state.md)
enables pins, paged transcripts, budgeted history and continuation by default. Set individual
switches under `conversationNavigation` to disable a feature while retaining its stored data.

If you register [Puppeteer tools](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/tools.md#puppeteer),
add site-specific network exclusions under `tools.puppeteer.blockedCidrs`. Set
`tools.puppeteer.requireSandbox` only after verifying sandbox support on the Linux host.

### Activity and delegated goals

Framework 1.17.0 includes [Activity and delegated goals](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/activity.md).
Leave delegation off until the database migrations have run. To try tracking
without allowing actions, set `delegation.mode` to `observe` and restart the
backend. The standalone scheduler handles reconciliation. If you run workers
separately, follow the [operating guide](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/deployment/delegation.md)
to configure the scheduler and check briefing delivery.

Planning stays off by default. After migration, set `DELEGATION_PLANNING_ENABLED=true`
to try planning with delegation configured. Set `DELEGATION_PLANNING_SHADOW=true`
to evaluate recommendations in shadow mode. The default replan limit is three per problem.

### Optional media and voice providers

To try Muse in the Media Library, supply `META_API_KEY` through your backend
environment. Set `META_IMAGES_PROVIDER_ENABLED=true` for images or
`META_VIDEOS_PROVIDER_ENABLED=true` for videos. To edit images, also enable
`IMAGE_EDITING_ENABLED`. The default edit limits are four inputs and four outputs.
Only raise them for [models that support more](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/using-gaia/meta-providers.md).

To offer the corresponding tools in chat, enable the relevant switches
(`IMAGE_GENERATION_TOOL_ENABLED`, `IMAGE_EDITING_TOOL_ENABLED` or
`VIDEO_GENERATION_TOOL_ENABLED`) and select the tools in **Settings â†’ Tools**.
Generation requests may incur provider charges.

To register an [Astra deployment on Azure Foundry](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/llms.md#gpt-63-astra-on-azure-foundry),
configure your connection and deployment in `config.local.yaml` and enable
`AZURE_LLM_PROVIDER_ENABLED`. The Azure Astra template accepts text and images.

For [managed GPT-Live on Azure](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/using-gaia/live/live-voice-operations.md),
deploy compatible media workers. On the API and workers set `GPT_LIVE_ENABLED=true`, `AZURE_GPT_LIVE_DEPLOYMENT`,
`AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_ENDPOINT_KEY`. Azure Realtime uses its
own WebSocket endpoint, key and deployment. Keep private deployment registrations
and credentials out of version control.

### Optional Live voice providers

Configure the backend and voice media workers together. Keep keys on the server.
Live providers start disabled. Enable only the ones you need. Google and Meta
can run independently of GPT-Live. GAIA delegation needs a working reasoning model for tasks.

- For [OpenAI GPT-Live 1.2](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/live.md#gpt-live-12-with-live-video),
  supply `OPENAI_API_KEY` and set `GPT_LIVE_ENABLED=true`. Calls start with sharing off.
  Users can share video after connecting if their device supports H.264 and
  the worker connects to OpenAI over WebRTC. Set `GPT_LIVE_VIDEO_ENABLED=false`
  for audio-only deployments. `GPT_LIVE_VIDEO_STREAM_FPS` sets the maximum send
  rate from 1 to 60 fps and defaults to 30.
  Provider (Responses) can include sampled frames in delegated requests.
  To include up to 15 seconds of caller audio as well, review your audio sharing
  policy before setting `GPT_LIVE_RESPONSES_MODEL=gpt-6.3-astra` and
  `GPT_LIVE_INCLUDE_INPUT_AUDIO=true`. Caller audio is excluded by default.
- For [Meta Muse Realtime Voice](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/live.md#meta-muse-realtime-voice),
  set `META_LIVE_ENABLED=true` and supply `META_API_KEY`. Start with GAIA tool
  handling. For Provider (Responses), check your key has access to
  `META_LIVE_RESPONSES_MODEL` (default `muse-ember-1.1`). Meta bills hosted
  reasoning separately. Muse supports audio and captions without camera sharing.
- For [Gemini Live 1 and Duplex 1](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/live.md#gemini-live-1-and-gemini-live-duplex-1),
  set `GOOGLE_LIVE_ENABLED=true` and supply `GOOGLE_AI_API_KEY`. Calls begin
  with audio. Set `GOOGLE_LIVE_VIDEO_ENABLED=false` to disable video sharing.

Restart the backend and workers, then select the model in Voice Call.
Keep `VOICE_MEDIA_SPECULATIVE_TOOL_PLANNING_SHADOW` off unless measuring
early planning. Enabling it can add model requests and cost.

### Conversation history and automatic compaction

The example sets `ai.llm.options.execution.context.mode` to `auto` explicitly so
the pinned backend package uses automatic context management for new Runs.
For a chat model that supports it, the adapter counts the request after reserving
output space. At 75% of the remaining window, GAIA requests compaction.
Adapters that support a target aim for 50%. Native OpenAI compaction controls
its own output size. More history and summary calls can increase token usage.
Saved messages stay intact.

To check history with OpenAI, start a chat, supply a unique test code, exchange
several more messages and ask for the original code. Reload to check the saved
answer. The local approval demo routes only the latest user command. It counts
that input in UTF-8 bytes and rejects commands that would require rewriting.
It exercises approval and restart behavior. Use a conversational provider for recall.

To turn off automatic compaction, merge the following into `config.local.yaml`
and restart the application and any separate Run workers.

```yaml
ai:
  llm:
    options:
      execution:
        context:
          mode: disabled
```

When no explicit output budget is set, chat uses the deployment or model default, then the known output limit.
For models without either value, set `GAIA_FALLBACK_OUTPUT_TOKENS` (default 8,192).
See [output budgets](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/llms.md#output-budgets).

Backend-core budgets history by tokens in disabled mode.
Automatic mode can use local token estimates when provider counting is unavailable.
When no model or operator window is available, GAIA uses a provider estimate
or a fallback of 32,768 tokens including output. Check `contextCountingSkips`
on new Runs to see when GAIA skipped provider counting.

See the [framework guide](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/long-running-runs.md#history-and-compaction).

### Audio and video in chat

For a model that accepts audio and video, such as `openai/gpt-6.3-astra`, install
FFmpeg and ffprobe on the API host and workers. Set `FFMPEG_PATH` and
`FFPROBE_PATH` if the executables are outside the search path. Keep private
object storage enabled.

The example defaults to GAIA processing. The worker extracts frames and audio
excerpts for the model. To also offer OpenAI hosting, change
`ai.llm.providers.openai.videoUnderstanding.allowedExecutionModes` to
`[client, server]` in [config.yaml](../config.yaml). Hosted processing sends
a temporary copy to OpenAI and requests expiry after one hour by default.
The hosted limit is 500,000,000 bytes, even for a selected time range.

Under `objectStorage`, the example allows resumable uploads of MP4s up to
1 GiB and audio up to 256 MiB or two hours, whichever comes first. Microphone
recordings default to two minutes. Generated videos have a separate 128 MiB
limit. Adjust the corresponding `BLOB_STORAGE_*` values in your environment.
For multiple API instances, set `BLOB_STORAGE_UPLOAD_STAGING_DIRECTORY` to a
private shared directory accessible to every instance.

See [video processing and retention](https://github.com/gaia-framework/gaia-framework/blob/v1.21.0/docs/docs/core-concepts/llms.md#video-processing-and-retention)
for processing options, tool behavior and retention settings.

## Voice and companion settings

In [config.yaml](../config.yaml), `VOICE_MEDIA_COMPANION_MODEL` selects the
model for optional AI companion reactions. It defaults to `openai/gpt-6-luna`.
Selecting a reaction model does not enable the companion in a client or
change the voice model.

Supported WebSocket clients renew credentials during a call by default.
Set `AUTH_WEBSOCKET_RENEWAL_ENABLED=false` only if you need to roll back
renewal.

## Run the root development Compose stack

Install Docker with Compose 2.24 or later and Node 24. In a fresh checkout, initialize the backend environment:

```sh
docker compose config --quiet
node infra/compose/self-hosted/init.ts dev@example.test .data/compose-dev
```

In `.data/compose-dev/backend.env`, choose one of the model configurations above. Keep its generated filesystem path `/app/data/blobs`. Compose loads the checked-in defaults, then the generated environment, then any root `.env`. A root `.env` from native development can override storage or database paths, so use a separate checkout or adjust those overrides for the container.

Compose builds the backend from this checkout using published npm packages and the [Framework 1.17.0 base image](self-hosted.md#build-the-backend-image-for-your-own-platform) for Linux AMD64 or ARM64, including Apple silicon.

```sh
docker compose up --build -d backend
```

If you are [building with local package archives](self-hosted.md#building-with-local-package-archives), set `GAIA_PACKAGE_DIR` in your shell to their absolute directory and use these commands instead:

```sh
docker compose -f docker-compose.yml -f infra/compose/self-hosted/compose.local-packages.yaml build backend
docker compose up --no-build -d backend
```

Check [API readiness](http://localhost:3001/health/ready). For the UIs, set `GAIA_FRONTEND_IMAGE` and `GAIA_ADMIN_FRONTEND_IMAGE` to images that support your host architecture, then run `docker compose up -d frontend dashboard`. Open [chat](http://localhost:3002) or the [admin dashboard](http://localhost:3000).

PostgreSQL, Redis, Neo4j and Mailpit publish their development ports on `127.0.0.1`. Containers on the Compose network use the service names, such as `redis:6379`. Physical devices connect to the backend or MQTT broker and can leave these bindings at their defaults.

To let another machine reach a service, set only that service's `GAIA_DEV_POSTGRES_BIND_ADDRESS`, `GAIA_DEV_REDIS_BIND_ADDRESS`, `GAIA_DEV_NEO4J_BIND_ADDRESS` or `GAIA_DEV_MAILPIT_BIND_ADDRESS` to the Docker host's LAN IP in the root `.env`, then run `docker compose up -d <service>` to apply it. Restrict access to trusted clients. Redis and Mailpit have no password in this stack. For a fresh Neo4j instance, set `GAIA_DEV_NEO4J_PASSWORD` before first start to replace the local example password (`test1234`). For an existing database, change the password in Neo4j before sharing it.

Database and attachment volumes survive `docker compose down` and container recreation. Keep the Compose project name and private settings to reuse them. If migrating from a container that kept files in its writable layer, stop it and copy its `/app/data` into the persistent volume before replacement. For SQLite, copy the database and any WAL files together and keep its configured path.

## Try the Microsoft Learn MCP server

Copy [the YAML template](../.gaia/mcp.example.yaml) to `.gaia/mcp.yaml` or [the JSON template](../.gaia/mcp.example.json) to `.gaia/mcp.json`. Set these in the active backend environment:

```dotenv
MCP_ENABLED=true
MCP_ENABLE_REMOTE=true
MCP_TOOL_ENABLED=true
```

For root Compose, add a read-only mount to `docker-compose.override.yml` (use the matching filename for JSON):

```yaml
services:
  backend:
    volumes:
      - ./.gaia/mcp.yaml:/app/.gaia/mcp.yaml:ro
```

Restart the native process or recreate the backend container, then enable the Microsoft Learn search tool in the client settings under **Tools**. Microsoft Learn uses a shared public endpoint. For user-specific connections, see the [Framework MCP guide](https://github.com/gaia-framework/gaia-framework/blob/HEAD/docs/docs/core-concepts/mcp.md#personal-oauth-connections).
