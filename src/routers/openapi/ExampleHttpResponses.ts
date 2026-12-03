import { z } from 'zod';
import { middlewareErrorResponses } from '@gaia-framework/backend-core/openapi';

export const ExampleMessageSchema = z.object({ message: z.string() });

// Shared middleware can reject even a GET carrying an invalid body or Origin.
export const exampleRequestErrors = middlewareErrorResponses(400, 403, 413, 415, 500);
