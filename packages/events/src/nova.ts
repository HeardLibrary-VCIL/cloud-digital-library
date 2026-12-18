import {
  InvokeModelCommand,
  ValidationException,
  type BedrockRuntimeClient,
} from '@aws-sdk/client-bedrock-runtime';
import { RefusedInputError, type ImageEmbedder, type TextEmbedder } from './embed.js';
import { NOVA_MME, TRANSCRIPT_NOVA_MME } from './layout.js';

/**
 * Amazon Nova Multimodal Embeddings on Bedrock (InvokeModel, synchronous) for images, as
 * document vectors (`GENERIC_INDEX`) at 1,024 dimensions, and for search queries, as text with
 * `IMAGE_RETRIEVAL` against them (S14b). Request and response shapes: the Nova user guide's
 * embeddings schema.
 */

/** The InvokeModel body for one image (JPEG bytes inline, base64). */
export function novaImageRequest(jpeg: Uint8Array, dimension: number = NOVA_MME.dimension) {
  return {
    schemaVersion: 'nova-multimodal-embed-v1',
    taskType: 'SINGLE_EMBEDDING',
    singleEmbeddingParams: {
      embeddingPurpose: 'GENERIC_INDEX',
      embeddingDimension: dimension,
      image: {
        format: 'jpeg',
        detailLevel: 'STANDARD_IMAGE',
        source: { bytes: Buffer.from(jpeg).toString('base64') },
      },
    },
  };
}

/**
 * The InvokeModel body for a transcript window (S2): its text as a document vector
 * (`GENERIC_INDEX`), at 1,024 dimensions. Windows stay under 1,500 characters, far inside the
 * model's 8,192.
 */
export function novaTextRequest(text: string, dimension: number = TRANSCRIPT_NOVA_MME.dimension) {
  return {
    schemaVersion: 'nova-multimodal-embed-v1',
    taskType: 'SINGLE_EMBEDDING',
    singleEmbeddingParams: {
      embeddingPurpose: 'GENERIC_INDEX',
      embeddingDimension: dimension,
      text: { truncationMode: 'END', value: text },
    },
  };
}

/** The InvokeModel body for a search query, embedded to be compared with image vectors. */
export function novaQueryRequest(text: string, dimension: number = NOVA_MME.dimension) {
  return {
    schemaVersion: 'nova-multimodal-embed-v1',
    taskType: 'SINGLE_EMBEDDING',
    singleEmbeddingParams: {
      embeddingPurpose: 'IMAGE_RETRIEVAL',
      embeddingDimension: dimension,
      text: { truncationMode: 'END', value: text },
    },
  };
}

interface NovaResponse {
  readonly embeddings?: readonly { readonly embedding?: readonly number[] }[];
}

function vectorOf(body: Uint8Array, modelId: string): number[] {
  const parsed = JSON.parse(new TextDecoder().decode(body)) as NovaResponse;
  const vector = parsed.embeddings?.[0]?.embedding;
  if (vector === undefined) throw new Error(`${modelId} returned no embedding`);
  return [...vector];
}

const invoke = (modelId: string, request: unknown) =>
  new InvokeModelCommand({
    modelId,
    contentType: 'application/json',
    accept: 'application/json',
    body: new TextEncoder().encode(JSON.stringify(request)),
  });

/**
 * The embedder. Bedrock refusing the input (`ValidationException`: an unreadable image, a
 * content-policy deflection) is a `RefusedInputError`; throttling and service errors propagate
 * for the queue to retry.
 */
export function novaImageEmbedder(
  client: BedrockRuntimeClient,
  options: { readonly modelId?: string; readonly key?: string; readonly dimension?: number } = {},
): ImageEmbedder {
  const modelId = options.modelId ?? NOVA_MME.modelId;
  const dimension = options.dimension ?? NOVA_MME.dimension;
  return {
    model: options.key ?? NOVA_MME.key,
    dimension,
    async embed(jpeg) {
      let response;
      try {
        response = await client.send(invoke(modelId, novaImageRequest(jpeg, dimension)));
      } catch (error) {
        if (error instanceof ValidationException) {
          throw new RefusedInputError('model-refused', `${modelId}: ${error.message}`, {
            cause: error,
          });
        }
        throw error;
      }
      return vectorOf(response.body, modelId);
    },
  };
}

/**
 * The transcript windows' embedder: Nova MME text at 1,024-d unless told otherwise. A refused
 * input (`ValidationException`) is a `RefusedInputError`; throttling and service errors propagate.
 */
export function novaTextEmbedder(
  client: BedrockRuntimeClient,
  options: { readonly modelId?: string; readonly key?: string; readonly dimension?: number } = {},
): TextEmbedder {
  const modelId = options.modelId ?? TRANSCRIPT_NOVA_MME.modelId;
  const dimension = options.dimension ?? TRANSCRIPT_NOVA_MME.dimension;
  return {
    model: options.key ?? TRANSCRIPT_NOVA_MME.key,
    dimension,
    async embed(text) {
      let response;
      try {
        response = await client.send(invoke(modelId, novaTextRequest(text, dimension)));
      } catch (error) {
        if (error instanceof ValidationException) {
          throw new RefusedInputError('model-refused', `${modelId}: ${error.message}`, {
            cause: error,
          });
        }
        throw error;
      }
      return vectorOf(response.body, modelId);
    },
  };
}

/** A search query's vector for image matches, from the model the image rows are from. */
export interface QueryEmbedder {
  /** Key of the image rows the vector is compared with, e.g. `nova-mme-3072`. */
  readonly model: string;
  embed(text: string, signal?: AbortSignal): Promise<number[]>;
}

/** Nova MME for search queries (S14b): one InvokeModel per query, abortable. */
export function novaQueryEmbedder(
  client: BedrockRuntimeClient,
  options: { readonly modelId?: string; readonly key?: string; readonly dimension?: number } = {},
): QueryEmbedder {
  const modelId = options.modelId ?? NOVA_MME.modelId;
  const dimension = options.dimension ?? NOVA_MME.dimension;
  return {
    model: options.key ?? NOVA_MME.key,
    async embed(text, signal) {
      const response = await client.send(
        invoke(modelId, novaQueryRequest(text, dimension)),
        signal !== undefined ? { abortSignal: signal } : {},
      );
      const vector = vectorOf(response.body, modelId);
      if (vector.length !== dimension) {
        throw new Error(`${modelId} returned ${String(vector.length)} dimensions`);
      }
      return vector;
    },
  };
}
