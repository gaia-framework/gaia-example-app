import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { writeOpenApiDocument } from '@gaia-framework/backend-core/openapi';
import { createExampleAppOpenApiDocument } from './createExampleAppOpenApiDocument.js';

const { values } = parseArgs({ options: { 'api-base-path': { type: 'string', default: '/api/v1' } } });
const document = createExampleAppOpenApiDocument({ apiBasePath: values['api-base-path'] });

writeOpenApiDocument(fileURLToPath(new URL('./', import.meta.url)), 'openapi', document);
console.info('Generated build/openapi/openapi.json and build/openapi/openapi.yaml');
