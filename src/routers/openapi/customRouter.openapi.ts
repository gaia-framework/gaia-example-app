import { jsonResponse, middlewareErrorResponses, readSecurity, type HttpApiContract } from '@gaia-framework/backend-core/openapi';
import { ExampleMessageSchema, exampleRequestErrors } from './ExampleHttpResponses.js';

export const customRouterContract: HttpApiContract = {
  router: 'ExampleAppCustomRouter',
  tags: [{ name: 'Example app', description: 'Application-owned public and authenticated GET examples.' }],
  paths: {
    '/foo': {
      get: {
        operationId: 'exampleAppGetFoo',
        summary: 'Read the authenticated example message',
        tags: ['Example app'],
        security: readSecurity,
        responses: {
          200: jsonResponse(ExampleMessageSchema, 'Example message.', { message: 'Foo endpoint' }),
          ...middlewareErrorResponses(401),
          ...exampleRequestErrors,
        },
      },
    },
    '/bar': {
      get: {
        operationId: 'exampleAppGetBar',
        summary: 'Read the public example message',
        tags: ['Example app'],
        security: [],
        responses: {
          200: jsonResponse(ExampleMessageSchema, 'Example message.', { message: 'Bar endpoint' }),
          ...exampleRequestErrors,
        },
      },
    },
  },
};
