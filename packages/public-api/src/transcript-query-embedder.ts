import { InvokeModelCommand, type BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { TRANSCRIPT_SEARCH_MODELS, type TranscriptSearchModel } from '@cdl/db';
import { NOVA_MME } from '@cdl/events/layout';
import type { QueryEmbedder } from '@cdl/events/nova';

/**
 * A search query's vector for the transcript rows (the video demo plan §2.4): Nova MME with
 * `TEXT_RETRIEVAL`, which the Nova guide names for a repository of text embeddings only, at
 * 1,024-d, the transcript windows' size (project lead, 2026-11-20). The image query (`novaQueryEmbedder`,
 * `IMAGE_RETRIEVAL` at 3,072-d) cannot stand in: Nova's sizes are separate outputs, and the
 * purpose differs. The same model as the image query, so the Public API's IAM grant covers it.
 */

/** The transcript rows search compares with: Nova MME text windows at 1,024-d. */
export const TRANSCRIPT_QUERY_MODEL: TranscriptSearchModel = 'nova-mme-1024';

/** The InvokeModel body for a search query, embedded to be compared with transcript windows. */
export function novaTranscriptQueryRequest(text: string, dimension: number) {
  return {
    schemaVersion: 'nova-multimodal-embed-v1',
    taskType: 'SINGLE_EMBEDDING',
    singleEmbeddingParams: {
      embeddingPurpose: 'TEXT_RETRIEVAL',
      embeddingDimension: dimension,
      text: { truncationMode: 'END', value: text },
    },
  };
}

interface NovaResponse {
  readonly embeddings?: readonly { readonly embedding?: readonly number[] }[];
}

/** Nova MME for transcript search queries: one InvokeModel per query, abortable. */
export function novaTranscriptQueryEmbedder(
  client: Pick<BedrockRuntimeClient, 'send'>,
  options: { readonly modelId?: string; readonly key?: TranscriptSearchModel } = {},
): QueryEmbedder {
  const modelId = options.modelId ?? NOVA_MME.modelId;
  const key = options.key ?? TRANSCRIPT_QUERY_MODEL;
  const { dimension } = TRANSCRIPT_SEARCH_MODELS[key];
  return {
    model: key,
    async embed(text, signal) {
      const response = await client.send(
        new InvokeModelCommand({
          modelId,
          contentType: 'application/json',
          accept: 'application/json',
          body: new TextEncoder().encode(
            JSON.stringify(novaTranscriptQueryRequest(text, dimension)),
          ),
        }),
        signal !== undefined ? { abortSignal: signal } : {},
      );
      const parsed = JSON.parse(new TextDecoder().decode(response.body)) as NovaResponse;
      const vector = parsed.embeddings?.[0]?.embedding;
      if (vector === undefined) throw new Error(`${modelId} returned no embedding`);
      if (vector.length !== dimension) {
        throw new Error(`${modelId} returned ${String(vector.length)} dimensions`);
      }
      return [...vector];
    },
  };
}
