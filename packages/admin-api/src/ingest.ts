import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { ExecutionAlreadyExists, StartExecutionCommand, type SFNClient } from '@aws-sdk/client-sfn';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  processingExecutionName,
  UPLOAD_URL_TTL_SECONDS,
  type ProcessingRequest,
  type ValidationRequest,
} from '@cdl/ingest/layout';

/**
 * What the batch routes need besides the database (ADR 0023, ADR 0025): signing upload URLs for
 * the ingest bucket, starting the asynchronous validator and starting the IngestBatch workflow.
 * Lambda uses `awsIngestPorts`; tests pass fakes.
 */

export interface UploadRequest {
  /** Key in the ingest bucket. */
  readonly key: string;
  readonly contentType: string;
  /** Exact size in bytes: the signature covers it, so S3 refuses any other length. */
  readonly size: number;
}

export interface SignedUpload {
  readonly url: string;
  /** Headers the PUT must carry as signed (Content-Length is set by any HTTP client). */
  readonly headers: Readonly<Record<string, string>>;
}

export interface IngestPorts {
  signUpload(request: UploadRequest): Promise<SignedUpload>;
  /** Invokes the validator asynchronously; resolves once the invocation is queued. */
  requestValidation(request: ValidationRequest): Promise<void>;
  /**
   * Starts the IngestBatch execution of a batch approved at `version`. Idempotent: the
   * execution is named after the batch and version, so a repeat finds the one that exists.
   */
  startProcessing(request: { readonly batchId: string; readonly version: number }): Promise<void>;
}

export interface AwsIngestConfig {
  readonly s3: S3Client;
  readonly lambda: LambdaClient;
  readonly sfn: SFNClient;
  readonly bucket: string;
  readonly validatorFunction: string;
  readonly stateMachineArn: string;
}

export function awsIngestPorts(config: AwsIngestConfig): IngestPorts {
  return {
    async signUpload({ key, contentType, size }) {
      const url = await getSignedUrl(
        config.s3,
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ContentType: contentType,
          ContentLength: size,
        }),
        {
          expiresIn: UPLOAD_URL_TTL_SECONDS,
          // The presigner signs neither by default; signed, S3 refuses a PUT with another
          // content type or length (build plan §6.10: the URL pins the content type).
          signableHeaders: new Set(['content-type', 'content-length']),
        },
      );
      return { url, headers: { 'content-type': contentType } };
    },
    async requestValidation(request) {
      const result = await config.lambda.send(
        new InvokeCommand({
          FunctionName: config.validatorFunction,
          InvocationType: 'Event',
          Payload: new TextEncoder().encode(JSON.stringify(request)),
        }),
      );
      if (result.StatusCode !== 202) {
        throw new Error(`The validator invocation returned ${String(result.StatusCode)}`);
      }
    },
    async startProcessing({ batchId, version }) {
      const input: ProcessingRequest = { batchId };
      try {
        await config.sfn.send(
          new StartExecutionCommand({
            stateMachineArn: config.stateMachineArn,
            name: processingExecutionName(batchId, version),
            input: JSON.stringify(input),
          }),
        );
      } catch (error) {
        // That execution already ran: it has (or had) this batch, which is all we want.
        if (!(error instanceof ExecutionAlreadyExists)) throw error;
      }
    },
  };
}
