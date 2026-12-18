import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DOWNLOAD_URL_TTL_SECONDS,
  IMPORT_SHEET_CONTENT_TYPE,
  IMPORT_UPLOAD_URL_TTL_SECONDS,
  type JobRequest,
} from '@cdl/metadata-jobs/layout';
import type { SignedUpload } from './ingest.js';

/**
 * What the export and import routes need besides the database (ADR 0027): signing the sheet
 * upload of an import (ingest bucket), signing the download of a finished export (artifacts
 * bucket) and starting the metadata-jobs function. Lambda uses `awsJobPorts`; tests pass fakes.
 */
export interface JobPorts {
  /** A presigned PUT for an import sheet of exactly `size` bytes (`text/csv`). */
  signSheetUpload(request: { readonly key: string; readonly size: number }): Promise<SignedUpload>;
  /** A presigned GET of a finished export. */
  signDownload(request: { readonly key: string }): Promise<string>;
  /** Invokes the jobs function asynchronously; resolves once the invocation is queued. */
  requestJob(request: JobRequest): Promise<void>;
}

export interface AwsJobConfig {
  readonly s3: S3Client;
  readonly lambda: LambdaClient;
  readonly ingestBucket: string;
  readonly artifactsBucket: string;
  readonly jobsFunction: string;
}

export function awsJobPorts(config: AwsJobConfig): JobPorts {
  return {
    async signSheetUpload({ key, size }) {
      const url = await getSignedUrl(
        config.s3,
        new PutObjectCommand({
          Bucket: config.ingestBucket,
          Key: key,
          ContentType: IMPORT_SHEET_CONTENT_TYPE,
          ContentLength: size,
        }),
        {
          expiresIn: IMPORT_UPLOAD_URL_TTL_SECONDS,
          // As for batch uploads (ADR 0023): S3 refuses another content type or length.
          signableHeaders: new Set(['content-type', 'content-length']),
        },
      );
      return { url, headers: { 'content-type': IMPORT_SHEET_CONTENT_TYPE } };
    },
    signDownload({ key }) {
      return getSignedUrl(
        config.s3,
        new GetObjectCommand({ Bucket: config.artifactsBucket, Key: key }),
        { expiresIn: DOWNLOAD_URL_TTL_SECONDS },
      );
    },
    async requestJob(request) {
      const result = await config.lambda.send(
        new InvokeCommand({
          FunctionName: config.jobsFunction,
          InvocationType: 'Event',
          Payload: new TextEncoder().encode(JSON.stringify(request)),
        }),
      );
      if (result.StatusCode !== 202) {
        throw new Error(`The metadata-jobs invocation returned ${String(result.StatusCode)}`);
      }
    },
  };
}
