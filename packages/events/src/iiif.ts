import { GetFunctionUrlConfigCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import { SignatureV4 } from '@smithy/signature-v4';
import type { AwsCredentialIdentityProvider, Checksum, SourceData } from '@smithy/types';
import { createHash, createHmac } from 'node:crypto';

type Digest = ReturnType<typeof createHash> | ReturnType<typeof createHmac>;
import { RefusedInputError, type ImageSource } from './embed.js';
import { embeddingImagePath } from './layout.js';

/**
 * Images for the embedder from the stage's own IIIF image function (ADR 0014), through its
 * Function URL. The URL accepts SigV4-signed callers only (`AWS_IAM`); the embedder's role may
 * invoke it, so private works render too and nothing goes through CloudFront. The function
 * renders a JPEG confined to 1,024 px (`embeddingImagePath`) from the pyramid on demand: no
 * TIFF reaches the model (no Bedrock embedding model accepts TIFF) and nothing new is stored.
 */

/** SHA-256 and HMAC-SHA-256 for the signer, from `node:crypto`. */
class NodeSha256 implements Checksum {
  private hash: Digest;
  private readonly secret: SourceData | undefined;

  constructor(secret?: SourceData) {
    this.secret = secret;
    this.hash = NodeSha256.start(secret);
  }

  private static start(secret: SourceData | undefined): Digest {
    return secret === undefined ? createHash('sha256') : createHmac('sha256', bytes(secret));
  }

  update(chunk: Uint8Array): void {
    this.hash.update(chunk);
  }

  digest(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(this.hash.digest()));
  }

  reset(): void {
    this.hash = NodeSha256.start(this.secret);
  }
}

function bytes(data: SourceData): Uint8Array {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export interface IiifImageSourceOptions {
  /** The Function URL (`https://<id>.lambda-url.<region>.on.aws/`). */
  readonly functionUrl: () => Promise<string>;
  readonly region: string;
  readonly credentials: AwsCredentialIdentityProvider;
  readonly fetch?: typeof fetch;
  /** Per request (default 20 s; the function's own timeout is 10 s). */
  readonly timeoutMs?: number;
}

export function iiifImageSource(options: IiifImageSourceOptions): ImageSource {
  const signer = new SignatureV4({
    service: 'lambda',
    region: options.region,
    credentials: options.credentials,
    sha256: NodeSha256,
  });
  const doFetch = options.fetch ?? fetch;
  return {
    async jpeg(image) {
      const { fileSetId } = image;
      const base = new URL(await options.functionUrl());
      const path = embeddingImagePath(fileSetId, image);
      const signed = await signer.sign({
        method: 'GET',
        protocol: 'https:',
        hostname: base.hostname,
        path,
        headers: { host: base.hostname },
      });
      const response = await doFetch(`https://${base.hostname}${path}`, {
        headers: signed.headers,
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      });
      if (response.status === 404) {
        throw new RefusedInputError('image-not-found', `IIIF has no image for ${fileSetId}`);
      }
      if (response.status === 400) {
        throw new RefusedInputError(
          'image-unrenderable',
          `IIIF could not render ${fileSetId}: ${(await response.text()).slice(0, 200)}`,
        );
      }
      // 403 (a missing grant), 5xx and throttling are infrastructure problems: retried.
      if (!response.ok) {
        throw new Error(`IIIF answered ${response.status} for ${fileSetId}`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/** The Function URL of the named IIIF function, read once per execution environment. */
export function functionUrlOf(lambda: LambdaClient, functionName: string): () => Promise<string> {
  let url: Promise<string> | undefined;
  return () => {
    url ??= lambda
      .send(new GetFunctionUrlConfigCommand({ FunctionName: functionName }))
      .then((config) => {
        if (config.FunctionUrl === undefined) {
          throw new Error(`${functionName} has no Function URL`);
        }
        return config.FunctionUrl;
      })
      .catch((error: unknown) => {
        url = undefined;
        throw error;
      });
    return url;
  };
}
