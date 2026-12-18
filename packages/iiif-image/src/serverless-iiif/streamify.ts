// Copyright 2019 Northwestern University
// SPDX-License-Identifier: Apache-2.0
//
// Vendored from samvera/serverless-iiif src/streamify.ts at
// 98f20a27a5830e1eb34ef4280cc1f88718513340 (see LICENSE and README.md in this directory).
// Modified by Cloud Digital Library contributors, 2026: ported to the repository's strict
// TypeScript settings; the buffered (STREAMIFY_DISABLED) variant encodes string bodies as
// UTF-8 instead of calling `toString("base64")` on them.

import { streamifyResponse as lambdaStreamifyResponse, type ResponseStream } from 'lambda-stream';
import type { LambdaContext, LambdaEvent, LambdaResponse } from './contracts.js';

type Handler = (event: LambdaEvent, context: LambdaContext) => Promise<LambdaResponse>;

/** The Lambda runtime's `HttpResponseStream.from(stream, prelude)`, when the runtime has it. */
interface HttpResponseStreamConstructor {
  from: (stream: ResponseStream, prelude: LambdaResponse) => void;
}

/* istanbul ignore next */
const maybeStream = (responseStream: ResponseStream, prelude: LambdaResponse): void => {
  const ctor = responseStream.constructor as Partial<HttpResponseStreamConstructor>;
  if (typeof ctor.from === 'function') {
    ctor.from(responseStream, prelude);
  } else {
    responseStream.setContentType('application/vnd.awslambda.http-integration-response');
    responseStream.write(JSON.stringify(prelude));
    responseStream.write(Buffer.alloc(8));
  }
};

const toBuffer = (body: LambdaResponse['body']): Buffer =>
  typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body ?? '');

const stringify = (handler: Handler) => {
  return async (event: LambdaEvent, context: LambdaContext) => {
    const result = await handler(event, context);
    const body = toBuffer(result.body).toString('base64');
    return { ...result, isBase64Encoded: true, body };
  };
};

const streamify = (handler: Handler) => {
  return lambdaStreamifyResponse(
    // lambda-stream types the event as an HTTP API v2 event and the context as optional; a
    // Function URL invocation always passes a Function URL event and a context.
    async (event, responseStream, context) => {
      if (context === undefined) throw new Error('Lambda context missing');
      const result = await handler(event as LambdaEvent, context);
      const { body, ...prelude } = result;
      maybeStream(responseStream, prelude);
      responseStream.write(body ?? '');
      responseStream.end();
    },
  );
};

export const streamifyResponse = (handler: Handler) => {
  if (process.env['STREAMIFY_DISABLED'] === 'true') return stringify(handler);
  return streamify(handler);
};
