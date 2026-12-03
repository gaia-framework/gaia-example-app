import { jsonResponse, middlewareErrorResponses, readSecurity, type HttpApiContract } from '@gaia-framework/backend-core/openapi';
import { ExampleMessageSchema, exampleRequestErrors } from './ExampleHttpResponses.js';

export const customRouter2Contract: HttpApiContract = {
  router: 'ExampleAppBaseRouter',
  tags: [{ name: 'Example app', description: 'Application-owned public and authenticated GET examples.' }],
  paths: {
    '/foo2': {
      get: {
        operationId: 'exampleAppGetFoo2',
        summary: 'Read the authenticated example message',
        tags: ['Example app'],
        security: readSecurity,
        responses: {
          200: jsonResponse(ExampleMessageSchema, 'Example message.', { message: 'Foo at base path' }),
          ...middlewareErrorResponses(401),
          ...exampleRequestErrors,
        },
      },
    },
    '/bar2': {
      get: {
        operationId: 'exampleAppGetBar2',
        summary: 'Read the public example message',
        tags: ['Example app'],
        security: [],
        responses: {
          200: jsonResponse(ExampleMessageSchema, 'Example message.', { message: 'Bar at base path' }),
          ...exampleRequestErrors,
        },
      },
    },
  },
};
