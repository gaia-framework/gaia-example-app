import type { GaiaOpenApiExtension } from '@gaia-framework/backend-core/openapi';
import { customRouterContract } from './customRouter.openapi.js';
import { customRouter2Contract } from './customRouter2.openapi.js';

/** Static metadata shared by offline generation and live router registration. */
export const customRouterExtensions = [
  { id: customRouterContract.router, mountPath: '/custom-router', contract: customRouterContract },
  { id: customRouter2Contract.router, mountPath: '/', contract: customRouter2Contract },
] as const satisfies readonly GaiaOpenApiExtension[];
