// Copyright 2019 Northwestern University
// SPDX-License-Identifier: Apache-2.0
//
// Vendored from samvera/serverless-iiif src/index.ts at
// 98f20a27a5830e1eb34ef4280cc1f88718513340 (see LICENSE and README.md in this directory).
// Modified by Cloud Digital Library contributors, 2026:
// - no preflight mode (see resolvers.ts);
// - failures are logged with Powertools Logger and answered with the IIIF error's status and a
//   message that never contains S3 locations; unexpected errors are a plain 500;
// - the unwrapped request handler is exported as `handleRequest` for tests;
// - images are rendered by BestFitProcessor (../best-fit.ts), which works around
//   iiif-processor refusing IIIF 3 best-fit sizes (`!w,h`) larger than the image;
// - every 4xx answer is logged, including the processor's error results;
// - ported to the repository's strict TypeScript settings.

import { Logger } from '@aws-lambda-powertools/logger';
import createDebug from 'debug';
import {
  IIIFError,
  type ContentResult,
  type GeometryFunction,
  type ProcessorResult,
  type StreamResolver,
} from 'iiif-processor';
import sharp from 'sharp';
import { BestFitProcessor } from '../best-fit.js';
import type { LambdaContext, LambdaEvent, LambdaResponse } from './contracts.js';
import { addCorsHeaders, getUri, inspect, isBrowserAutoFetch, parseDensity } from './helpers.js';
import { resolverFactory } from './resolvers.js';
import { streamifyResponse } from './streamify.js';

const debug = createDebug('serverless-iiif:lambda');
const debugVerbose = createDebug('serverless-iiif-v:lambda');
const logger = new Logger();

// Small route helpers reduce complexity of the main handler
const isOptions = (event: LambdaEvent): boolean => event.requestContext.http.method === 'OPTIONS';
const isRoot = (event: LambdaEvent): boolean => event.requestContext.http.path === '/';
const isPing = (event: LambdaEvent): boolean =>
  /^\/iiif\/\d+\/?$/.test(event.requestContext.http.path);

const handleOptions = (): LambdaResponse => ({ statusCode: 204, body: '' });
const handlePing = (): LambdaResponse => ({
  statusCode: 200,
  headers: { 'Content-Type': 'text/plain' },
  isBase64Encoded: false,
  body: 'OK',
});
const handleNotFound = (): LambdaResponse => ({
  statusCode: 404,
  headers: { 'Content-Type': 'text/plain' },
  isBase64Encoded: false,
  body: 'Not Found',
});

const handleServiceDiscoveryRequestFunc = (): LambdaResponse => {
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
    },
    isBase64Encoded: false,
    body: JSON.stringify({
      links: [
        {
          href: '/iiif/2/{:id}',
          name: 'IIIF Image API v2 endpoint',
        },
        {
          href: '/iiif/3/{:id}',
          name: 'IIIF Image API v3 endpoint',
        },
      ],
      versions: { ...sharp.versions },
    }),
  };
};

type SharpOptions = Record<string, unknown> & { jp2?: Record<string, unknown> };

const buildProcessor = (
  uri: string,
  streamResolver: StreamResolver,
  geometryFunction: GeometryFunction,
  density?: number,
  sharpOptions: SharpOptions = {},
) => {
  const debugBorder = process.env['debugBorder'] === 'true';
  const pageThreshold = parseInt(process.env['pageThreshold'] ?? '') || undefined;
  return new BestFitProcessor(uri, streamResolver, {
    geometryFunction,
    debugBorder,
    sharpOptions,
    ...(density !== undefined ? { density } : {}),
    ...(pageThreshold !== undefined ? { pageThreshold } : {}),
  });
};

const executeWithJp2Retry = async (
  uri: string,
  streamResolver: StreamResolver,
  geometryFunction: GeometryFunction,
  density?: number,
  sharpOptions: SharpOptions = {},
): Promise<ProcessorResult> => {
  try {
    return await buildProcessor(
      uri,
      streamResolver,
      geometryFunction,
      density,
      sharpOptions,
    ).execute();
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes('Invalid tile part index') &&
      !sharpOptions.jp2?.['oneshot']
    ) {
      logger.warn('Encountered JP2 tile part index error. Trying oneshot load.');
      return await buildProcessor(uri, streamResolver, geometryFunction, density, {
        ...sharpOptions,
        jp2: { ...sharpOptions.jp2, oneshot: true },
      }).execute();
    }
    throw err;
  }
};

/** Logs a 5xx failure; only 4xx IIIF errors (bad requests, unknown ids) pass their message on. */
const errorResponse = (err: unknown): LambdaResponse => {
  const statusCode = err instanceof IIIFError ? (err.statusCode ?? 500) : 500;
  if (statusCode >= 500) {
    logger.error('IIIF request failed', err instanceof Error ? err : String(err));
  }
  const message =
    err instanceof IIIFError && statusCode < 500 ? err.message : 'Internal Server Error';
  return {
    statusCode,
    headers: { 'Content-Type': 'text/plain' },
    body: message,
  };
};

const handleImageRequest = async (event: LambdaEvent): Promise<LambdaResponse> => {
  const density = parseDensity(process.env['density']);
  const { streamResolver, geometryFunction } = resolverFactory();
  let response: LambdaResponse;
  try {
    const uri = getUri(event);
    const result = await executeWithJp2Retry(uri, streamResolver, geometryFunction, density);

    response = makeResponse(result);
  } catch (err) {
    response = errorResponse(err);
  }
  const statusCode = response.statusCode ?? 200;
  if (statusCode >= 400 && statusCode < 500) {
    logger.warn('IIIF request rejected', {
      statusCode,
      path: event.requestContext.http.path,
      reason: typeof response.body === 'string' ? response.body : undefined,
    });
  }
  return response;
};

const linksHeader = (result: ContentResult): string | undefined => {
  const links = (['canonical', 'profile'] as const)
    .map((rel) => ({ rel, value: result[`${rel}Link`] }))
    .filter(({ value }) => value)
    .map(({ rel, value }) => `<${value ?? ''}>; rel=${rel}`);
  return links.length > 0 ? links.join(',') : undefined;
};

const makeResponse = (result: ProcessorResult): LambdaResponse => {
  switch (result.type) {
    case 'content': {
      const link = linksHeader(result);
      return {
        statusCode: 200,
        headers: {
          'Content-Type': result.contentType,
          ...(link !== undefined ? { Link: link } : {}),
          Vary: 'Accept',
        },
        isBase64Encoded: false,
        body: result.body,
      };
    }
    case 'error':
      if (result.statusCode >= 500) {
        return errorResponse(new IIIFError(result.message, { statusCode: result.statusCode }));
      }
      return {
        statusCode: result.statusCode,
        headers: {
          'Content-Type': 'text/plain',
          Vary: 'Accept',
        },
        body: result.message,
      };
    case 'redirect':
      return {
        statusCode: 303,
        headers: {
          Location: result.location,
          Vary: 'Accept',
        },
        body: 'Redirecting...',
      };
  }
};

/** The request handler before response streaming is applied. */
export const handleRequest = async (
  event: LambdaEvent,
  context: LambdaContext,
): Promise<LambdaResponse> => {
  debugVerbose(`Event: ${inspect(event)}`);
  debug(`http path: ${event.requestContext.http.path}`);
  context.callbackWaitsForEmptyEventLoop = false;

  if (isPing(event)) return handlePing();

  let response: LambdaResponse;
  if (isOptions(event)) {
    response = handleOptions();
  } else if (isRoot(event)) {
    response = handleServiceDiscoveryRequestFunc();
  } else if (isBrowserAutoFetch(event.requestContext.http.path)) {
    response = handleNotFound();
  } else {
    response = await handleImageRequest(event);
  }
  return addCorsHeaders(event, response);
};

export const handler = streamifyResponse(handleRequest);
