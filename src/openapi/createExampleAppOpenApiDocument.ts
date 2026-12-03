import { createGaiaOpenApiDocument, type GaiaOpenApiOptions } from '@gaia-framework/backend-core/openapi';
import { openApiMetadata } from './metadata.js';
import { customRouterExtensions } from '../routers/openapi/extensions.js';

/** Pure composition: no app entrypoint, router handlers, config files or provider startup. */
export function createExampleAppOpenApiDocument(options: Omit<GaiaOpenApiOptions, 'extensions'> = {}) {
  return createGaiaOpenApiDocument({
    ...openApiMetadata,
    ...options,
    info: { ...openApiMetadata.info, ...options.info },
    extensions: customRouterExtensions,
  });
}
