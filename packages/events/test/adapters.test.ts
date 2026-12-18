import {
  BedrockRuntimeClient,
  InvokeModelCommand,
  ThrottlingException,
  ValidationException,
} from '@aws-sdk/client-bedrock-runtime';
import { GetFunctionUrlConfigCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  embeddingImagePath,
  functionUrlOf,
  iiifImageSource,
  novaImageEmbedder,
  novaImageRequest,
  novaMmeModel,
  novaQueryEmbedder,
  novaQueryRequest,
  RefusedInputError,
} from '../src/index.js';

/** The value, which the test expects to be there. */
function defined<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}

/** The two adapters of the embedder: Nova MME on Bedrock and the IIIF Function URL. */

describe('novaImageEmbedder', () => {
  const bedrock = mockClient(BedrockRuntimeClient);
  beforeEach(() => bedrock.reset());

  it('asks Nova MME for a 3,072-d GENERIC_INDEX vector of the JPEG by default', async () => {
    bedrock.on(InvokeModelCommand).resolves({
      body: new TextEncoder().encode(
        JSON.stringify({ embeddings: [{ embeddingType: 'IMAGE', embedding: [0.5, -0.25] }] }),
      ) as never,
    });
    const embedder = novaImageEmbedder(new BedrockRuntimeClient({}));
    expect(embedder).toMatchObject({ model: 'nova-mme-3072', dimension: 3072 });
    expect(await embedder.embed(new Uint8Array([0xff, 0xd8]))).toEqual([0.5, -0.25]);
    const input = defined(bedrock.commandCalls(InvokeModelCommand)[0]).args[0].input;
    expect(input.modelId).toBe('amazon.nova-2-multimodal-embeddings-v1:0');
    expect(JSON.parse(new TextDecoder().decode(input.body as Uint8Array))).toEqual(
      novaImageRequest(new Uint8Array([0xff, 0xd8])),
    );
    expect(novaImageRequest(new Uint8Array([0xff, 0xd8]))).toEqual({
      schemaVersion: 'nova-multimodal-embed-v1',
      taskType: 'SINGLE_EMBEDDING',
      singleEmbeddingParams: {
        embeddingPurpose: 'GENERIC_INDEX',
        embeddingDimension: 3072,
        image: { format: 'jpeg', detailLevel: 'STANDARD_IMAGE', source: { bytes: '/9g=' } },
      },
    });
  });

  it('turns a ValidationException into a refusal and lets throttling through', async () => {
    const embedder = novaImageEmbedder(new BedrockRuntimeClient({}));
    bedrock
      .on(InvokeModelCommand)
      .rejectsOnce(new ValidationException({ message: 'bad image', $metadata: {} }))
      .rejectsOnce(new ThrottlingException({ message: 'slow down', $metadata: {} }));
    await expect(embedder.embed(new Uint8Array([1]))).rejects.toBeInstanceOf(RefusedInputError);
    await expect(embedder.embed(new Uint8Array([1]))).rejects.toBeInstanceOf(ThrottlingException);
  });

  it('fails when Nova returns no vector', async () => {
    bedrock.on(InvokeModelCommand).resolves({ body: new TextEncoder().encode('{}') as never });
    await expect(
      novaImageEmbedder(new BedrockRuntimeClient({})).embed(new Uint8Array([1])),
    ).rejects.toThrow(/no embedding/);
  });
});

describe('novaQueryEmbedder', () => {
  const bedrock = mockClient(BedrockRuntimeClient);
  beforeEach(() => bedrock.reset());

  it('embeds a search query as text against the image vectors (IMAGE_RETRIEVAL)', async () => {
    const vector = Array.from({ length: 3072 }, (_, i) => i / 3072);
    bedrock.on(InvokeModelCommand).resolves({
      body: new TextEncoder().encode(
        JSON.stringify({ embeddings: [{ embeddingType: 'TEXT', embedding: vector }] }),
      ) as never,
    });
    const embedder = novaQueryEmbedder(new BedrockRuntimeClient({}));
    expect(embedder.model).toBe('nova-mme-3072');
    expect(await embedder.embed('a girl and her little dog')).toEqual(vector);
    const input = defined(bedrock.commandCalls(InvokeModelCommand)[0]).args[0].input;
    expect(JSON.parse(new TextDecoder().decode(input.body as Uint8Array))).toEqual({
      schemaVersion: 'nova-multimodal-embed-v1',
      taskType: 'SINGLE_EMBEDDING',
      singleEmbeddingParams: {
        embeddingPurpose: 'IMAGE_RETRIEVAL',
        embeddingDimension: 3072,
        text: { truncationMode: 'END', value: 'a girl and her little dog' },
      },
    });
    expect(novaQueryRequest('x').singleEmbeddingParams.embeddingPurpose).toBe('IMAGE_RETRIEVAL');
  });

  it('embeds for the 1,024-d rows when asked', async () => {
    bedrock.on(InvokeModelCommand).resolves({
      body: new TextEncoder().encode(
        JSON.stringify({ embeddings: [{ embedding: Array.from({ length: 1024 }, () => 0.5) }] }),
      ) as never,
    });
    const embedder = novaQueryEmbedder(new BedrockRuntimeClient({}), novaMmeModel('nova-mme-1024'));
    expect(embedder.model).toBe('nova-mme-1024');
    expect(await embedder.embed('lion')).toHaveLength(1024);
    const input = defined(bedrock.commandCalls(InvokeModelCommand)[0]).args[0].input;
    expect(
      (
        JSON.parse(new TextDecoder().decode(input.body as Uint8Array)) as {
          singleEmbeddingParams: { embeddingDimension: number };
        }
      ).singleEmbeddingParams.embeddingDimension,
    ).toBe(1024);
    expect(novaMmeModel('nova-mme-512')).toBeUndefined();
  });

  it('fails on a vector of the wrong size', async () => {
    bedrock.on(InvokeModelCommand).resolves({
      body: new TextEncoder().encode(JSON.stringify({ embeddings: [{ embedding: [1] }] })) as never,
    });
    await expect(novaQueryEmbedder(new BedrockRuntimeClient({})).embed('x')).rejects.toThrow(
      /1 dimensions/,
    );
  });
});

describe('iiifImageSource', () => {
  const credentials = () =>
    Promise.resolve({
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'secret',
      sessionToken: 'token',
    });
  const FILE_SET = '0190a000-0000-7000-8000-000000000042';
  const IMAGE = { fileSetId: FILE_SET, width: 3000, height: 2000 };

  function source(respond: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const images = iiifImageSource({
      functionUrl: () => Promise.resolve('https://abc123.lambda-url.us-east-1.on.aws/'),
      region: 'us-east-1',
      credentials,
      fetch: ((url: string, init: RequestInit) => {
        calls.push({ url, init });
        return Promise.resolve(respond(url, init));
      }) as typeof fetch,
    });
    return { images, calls };
  }

  it('GETs the !1024,1024 JPEG from the Function URL, signed for the lambda service', async () => {
    const { images, calls } = source(
      () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 }),
    );
    expect(await images.jpeg(IMAGE)).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
    expect(defined(calls[0]).url).toBe(
      `https://abc123.lambda-url.us-east-1.on.aws/iiif/3/${FILE_SET}/full/1024,/0/default.jpg`,
    );
    const headers = defined(calls[0]).init.headers as Record<string, string>;
    expect(headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/lambda\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(headers['x-amz-security-token']).toBe('token');
    expect(headers['host']).toBe('abc123.lambda-url.us-east-1.on.aws');
  });

  it('confines the image to 1,024 px without asking iiif-processor to upscale', () => {
    // iiif-processor 8 answers `!1024,1024` with 400 "requires upscaling" when either side is
    // under 1,024 px (demo, 2026-10-27: 3000 x 750 panoramas), so the size names the long side.
    const path = (width: number | null, height: number | null) =>
      embeddingImagePath(FILE_SET, { width, height });
    expect(path(3000, 750)).toBe(`/iiif/3/${FILE_SET}/full/1024,/0/default.jpg`);
    expect(path(750, 3000)).toBe(`/iiif/3/${FILE_SET}/full/,1024/0/default.jpg`);
    expect(path(2048, 2048)).toBe(`/iiif/3/${FILE_SET}/full/1024,/0/default.jpg`);
    expect(path(1024, 600)).toBe(`/iiif/3/${FILE_SET}/full/max/0/default.jpg`);
    expect(path(800, 600)).toBe(`/iiif/3/${FILE_SET}/full/max/0/default.jpg`);
    expect(path(null, 600)).toBe(`/iiif/3/${FILE_SET}/full/!1024,1024/0/default.jpg`);
    expect(embeddingImagePath(FILE_SET)).toBe(`/iiif/3/${FILE_SET}/full/!1024,1024/0/default.jpg`);
  });

  it('refuses a file set IIIF has no image for or cannot render, and retries the rest', async () => {
    await expect(
      source(() => new Response('', { status: 404 })).images.jpeg(IMAGE),
    ).rejects.toMatchObject({
      code: 'image-not-found',
    });
    await expect(
      source(() => new Response('Invalid size', { status: 400 })).images.jpeg(IMAGE),
    ).rejects.toMatchObject({ code: 'image-unrenderable' });
    const forbidden = source(() => new Response('', { status: 403 })).images.jpeg(IMAGE);
    await expect(forbidden).rejects.not.toBeInstanceOf(RefusedInputError);
    await expect(
      source(() => new Response('', { status: 503 })).images.jpeg(IMAGE),
    ).rejects.toThrow(/503/);
  });
});

describe('functionUrlOf', () => {
  const lambda = mockClient(LambdaClient);
  beforeEach(() => lambda.reset());

  it('reads the Function URL once, and again after a failure', async () => {
    lambda
      .on(GetFunctionUrlConfigCommand)
      .rejectsOnce(new Error('not yet'))
      .resolves({ FunctionUrl: 'https://x.lambda-url.us-east-1.on.aws/' });
    const url = functionUrlOf(new LambdaClient({}), 'cdl-test-iiif-image');
    await expect(url()).rejects.toThrow('not yet');
    expect(await url()).toBe('https://x.lambda-url.us-east-1.on.aws/');
    expect(await url()).toBe('https://x.lambda-url.us-east-1.on.aws/');
    expect(lambda.commandCalls(GetFunctionUrlConfigCommand)).toHaveLength(2);
    expect(defined(lambda.commandCalls(GetFunctionUrlConfigCommand)[0]).args[0].input).toEqual({
      FunctionName: 'cdl-test-iiif-image',
    });
  });
});
