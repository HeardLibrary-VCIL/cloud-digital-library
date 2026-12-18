// Copyright 2019 Northwestern University
// SPDX-License-Identifier: Apache-2.0
//
// Vendored from samvera/serverless-iiif src/resolvers.ts at
// 98f20a27a5830e1eb34ef4280cc1f88718513340 (see LICENSE and README.md in this directory).
// Modified by Cloud Digital Library contributors, 2026:
// - identifiers resolve to pairtree keys (../pairtree.ts) instead of `resolverTemplate`, and
//   anything that is not a file-set UUID is a 404 before S3 is called;
// - the preflight resolver (`x-preflight-location` / `x-preflight-dimensions` request headers,
//   which let a caller pick the S3 location) is removed;
// - S3 errors become IIIF 404/500 errors without the bucket or key in the message, and the S3
//   client is created once per execution environment;
// - tile-size environment defaults are no longer overwritten when the metadata has none;
// - ported to the repository's strict TypeScript settings.

import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import createDebug from 'debug';
import {
  IIIFError,
  type GeometryFunction,
  type ImageGeometry,
  type StreamResolver,
} from 'iiif-processor';
import { isFileSetId, pyramidKey } from '../pairtree.js';
import { inspect } from './helpers.js';

const debug = createDebug('serverless-iiif:resolvers');

export interface Resolvers {
  streamResolver: StreamResolver;
  geometryFunction: GeometryFunction;
}

export interface S3Location {
  Bucket: string;
  Key: string;
}

let client: S3Client | undefined;
const s3 = (): S3Client => (client ??= new S3Client({}));

/** For tests: drop the cached client so a mocked one is picked up. */
export const resetS3Client = (): void => {
  client = undefined;
};

/** Status codes for which S3 says "no such object": 403 is what S3 returns without ListBucket. */
const NOT_FOUND_STATUSES = new Set([403, 404]);

const iiifErrorFromS3Error = (err: unknown, location: S3Location): IIIFError => {
  const status = err instanceof S3ServiceException ? err.$metadata.httpStatusCode : undefined;
  debug(`S3 error for ${inspect(location)}: ${String(err)}`);
  if (status !== undefined && NOT_FOUND_STATUSES.has(status)) {
    return new IIIFError('Not Found', { statusCode: 404 });
  }
  const error = new IIIFError('Image source unavailable', { statusCode: 500 });
  error.cause = err;
  return error;
};

// Compute the stream location of an identifier (a file-set id).
export const streamLocation = (id: string): S3Location => {
  const bucket = process.env['sourceBucket'];
  if (bucket === undefined || bucket === '') {
    throw new IIIFError('Image source bucket is not configured', { statusCode: 500 });
  }
  if (!isFileSetId(id)) throw new IIIFError('Not Found', { statusCode: 404 });
  const result = { Bucket: bucket, Key: pyramidKey(id) };
  debug(`Resolved stream location for ID ${id}: ${inspect(result)}`);
  return result;
};

// Create input stream from S3 location
export const s3Stream = async (location: S3Location): Promise<NodeJS.ReadableStream> => {
  try {
    const s3Response = await s3().send(new GetObjectCommand(location));
    return s3Response.Body as NodeJS.ReadableStream;
  } catch (err) {
    throw iiifErrorFromS3Error(err, location);
  }
};

const readNumberFromMetadata = (
  metadata: Record<string, string> | undefined,
  key: string,
): number | undefined => {
  if (!metadata) return undefined;
  const value = metadata[key] ?? metadata[`iiif-${key}`];
  if (value) {
    const num = Number(value);
    if (!isNaN(num)) {
      return num;
    }
  }
  return undefined;
};

const tileSizeDefaults = (): Pick<ImageGeometry, 'tileWidth' | 'tileHeight'> => {
  const { tileWidth, tileHeight, tileSize } = process.env;
  if (tileWidth && tileHeight) {
    return { tileWidth: Number(tileWidth), tileHeight: Number(tileHeight) };
  }
  if (tileSize) {
    const size = Number(tileSize);
    return { tileWidth: size, tileHeight: size };
  }
  return {};
};

/** Copies only the defined values, so `exactOptionalPropertyTypes` holds for `ImageGeometry`. */
const defined = (geometry: Record<string, number | undefined>): ImageGeometry =>
  Object.fromEntries(Object.entries(geometry).filter(([, v]) => v !== undefined));

// Retrieve dimensions from S3 metadata
const geometryRetriever = async (location: S3Location): Promise<ImageGeometry> => {
  try {
    const { Metadata } = await s3().send(new HeadObjectCommand(location));
    return defined({
      ...tileSizeDefaults(),
      width: readNumberFromMetadata(Metadata, 'width'),
      height: readNumberFromMetadata(Metadata, 'height'),
      pages: readNumberFromMetadata(Metadata, 'pages'),
      tileWidth:
        readNumberFromMetadata(Metadata, 'tilewidth') ??
        readNumberFromMetadata(Metadata, 'tilesize') ??
        tileSizeDefaults().tileWidth,
      tileHeight:
        readNumberFromMetadata(Metadata, 'tileheight') ??
        readNumberFromMetadata(Metadata, 'tilesize') ??
        tileSizeDefaults().tileHeight,
    });
  } catch (err) {
    throw iiifErrorFromS3Error(err, location);
  }
};

export const resolverFactory = (): Resolvers => {
  return {
    streamResolver: async ({ id }) => s3Stream(streamLocation(id)),
    geometryFunction: async ({ id }) => geometryRetriever(streamLocation(id)),
  };
};
