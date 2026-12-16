# Extend the example backend

The API and the Runs worker both load the app’s tools, model providers and device registrations from [`createBackendOptions()`](../src/backendOptions.ts). Register an extension there so a chat that resumes on a worker can still use it.

## Provider context

New Runs use [automatic context management](setup.md#conversation-history-and-automatic-compaction).
For a provider with a native request loop, pass a `RunContextAdapter` to
`session.prepareRequest(binding, input, adapter)` and use the returned input.
Count the complete native request, reserve space for output and compact only
history that is safe to summarize. The demo provider counts the bytes in one
local command. Use your provider's token counter for an actual model.

## Try the approval demo

Start the backend and sign in to a compatible GAIA frontend using the [setup guide](setup.md). The **Approval Demo Provider** runs locally and needs no model API key. Keep the same `TOOL_APPROVALS_PROVIDER_CONTINUATION_ENCRYPTION_KEY` across restarts and on any separate Runs workers so they can resume a pending approval.

1. Select **Approval Demo Provider** (`example-provider/approval-demo`) for a new chat. In **Settings → Tools**, enable `approval_required_send_demo_message` from the **external** collection.
2. Send `approval demo`. Inspect the recipient and message in the approval card. Approving returns a local receipt beginning with `demo-`. Rejecting skips the handler. The example sends nothing to the recipient.
3. Enable `get_jokes` from the same collection and send `parallel approval demo`. The joke runs immediately. The message waits for your decision.

The [message tool](../src/tools/approvalDemoTool.ts) defines the arguments, approval policy and receipt. The [model provider](../src/llms/example/ExampleLLMProvider.ts) requests the tools through the Framework coordinator and consumes the results. To test approval and rejection across a backend restart, run `yarn test:integration`.

## Add a tool

Start with `get_jokes` in [the external tool collection](../src/tools/tools.ts). To try a small change, edit the string returned by `getJoke()`, rebuild and restart the backend, then send `parallel approval demo` again. Open the `get_jokes` result to see your text.

To add a function to this collection, define its schema in `externalToolSchemas` and add the schema and handler to `toolSpec.functions`. For a new collection, add it to the `tools` array in `createBackendOptions()`. Write a [tool test](../src/tools/tools.test.ts) for your function and run `yarn test`. To invoke a new function from chat, select a tool-capable model and enable the function in **Settings → Tools**. The local demo provider calls the functions named in its example prompts.

## Other extension points

| To add | Start here |
| --- | --- |
| HTTP endpoint | Register an Express handler and describe its public contract. [App OpenAPI guide](openapi.md#maintain-a-custom-contract) |
| Model provider | Register a factory in `llmProviderFactories`. The [example provider tests](../src/llms/example/ExampleLLMProvider.test.ts) exercise tool selection, approval and resumption. |
| Database migration | Add a timestamped Knex migration under [`src/migrations`](../src/migrations/20261125000100_create_example_inventory_items.ts). The [app configuration](../config.yaml) loads the compiled migrations from `build/migrations` and records them in `example_app_migrations`. |
| Device runtime | Register the enrollment metadata and add the implementation to the device launcher. [Connected devices](connected-devices.md) |
