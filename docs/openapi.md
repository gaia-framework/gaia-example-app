# Application OpenAPI reference

The app serves a single API reference that includes Framework endpoints and this repository’s four example routes. Custom route definitions are shared by the running backend and the offline generator.

## Try the example routes

Start the backend with the [setup guide](setup.md). The default port is 3001 and the default API prefix is `/api/v1`.

```sh
curl http://localhost:3001/api/v1/custom-router/bar
```

The response is `{"message":"Bar endpoint"}`. The following paths are relative to the API prefix.

| GET path | Access | Message |
| --- | --- | --- |
| `/custom-router/bar` | Public | `Bar endpoint` |
| `/custom-router/foo` | Signed in | `Foo endpoint` |
| `/bar2` | Public | `Bar at base path` |
| `/foo2` | Signed in | `Foo at base path` |

To browse the reference, set `OPENAPI_ENABLED=true` in the backend environment and restart. Open [the local reference](http://localhost:3001/api/v1/docs) or download `/api/v1/openapi.json` or `/api/v1/openapi.yaml`. Enabling the reference makes these documentation URLs publicly readable. Each API endpoint still enforces its own access rules.

## Generate the reference offline

From an installed checkout, run `yarn openapi:check`. It builds the app, writes `build/openapi/openapi.json` and `build/openapi/openapi.yaml`, runs the contract tests and lints the result. Generation can run without a backend, database or provider key.

The offline generator uses `/api/v1` by default. If you changed the backend’s `apiBasePath`, pass the same prefix after building the app.

```sh
node build/openapi/generate.js --api-base-path /example/v2
```

## Maintain a custom contract

1. Add the handler to an Express router. The [mounted router](../src/routers/customRouter.ts) shows both a public GET and a GET protected by `authMiddleware()`.
2. Describe the same method, paths relative to the mount, response bodies and access rules in [the router contract](../src/routers/openapi/customRouter.openapi.ts). Give each operation a unique ID. The contract describes access, while the handler’s middleware enforces it.
3. For a new router, add its mount path and contract to [the extension list](../src/routers/openapi/extensions.ts) and register the router with that entry in [`registerRouters()`](../src/routers/registerRouters.ts). The [offline generator](../src/openapi/createExampleAppOpenApiDocument.ts) reads that same list. Change the API title or description in the [shared metadata](../src/openapi/metadata.ts).
4. Run `yarn openapi:check` and `yarn test:integration`. The [contract tests](../src/routers/openapi/CustomContracts.test.ts) check registered paths and methods. The [integration tests](../test/integration/PublishedBackend.integration.test.ts) check the HTTP responses and compare the running reference with the generated document.
