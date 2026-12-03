import { readFileSync } from 'node:fs';
import type { GaiaOpenApiOptions } from '@gaia-framework/backend-core/openapi';

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

/** Shared by offline generation and the live reference; no application configuration is loaded. */
export const openApiMetadata: Pick<GaiaOpenApiOptions, 'info' | 'servers'> = {
  info: {
    title: 'GAIA Example App HTTP API',
    version,
    description: 'GAIA Framework HTTP API with custom example application routes. Optional framework operations require their documented configuration.',
  },
  servers: [{ url: '/' }],
};
