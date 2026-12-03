import { GaiaBackendBuilder } from "@gaia-framework/backend-core";
import customRouter from "./customRouter.js";
import customRouter2 from "./customRouter2.js";
import { customRouterExtensions } from './openapi/extensions.js';

export function registerRouters(backend: GaiaBackendBuilder) {
  const [mounted, base] = customRouterExtensions;
  backend.registerRouter(mounted.mountPath, customRouter, { openapi: mounted.contract });
  backend.registerRouter(customRouter2, { openapi: base.contract });
}
