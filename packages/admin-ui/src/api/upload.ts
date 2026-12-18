/**
 * Browser uploads straight to S3 with the presigned PUT URLs the Admin API hands out (batch
 * files and sheets, ADR 0023; import sheets, ADR 0027). XMLHttpRequest rather than fetch: it
 * reports upload progress. The URL's signature covers the content type and length, so the
 * request carries exactly the headers the API returned and the browser sets the length.
 */

export interface UploadTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export class UploadError extends Error {
  override readonly name = 'UploadError';
  constructor(
    /** HTTP status from S3, or 0 when the request did not complete (network, CORS). */
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Uploader = (
  target: UploadTarget,
  body: Blob,
  onProgress?: (loadedBytes: number) => void,
) => Promise<void>;

export const xhrUploader: Uploader = (target, body, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', target.url);
    for (const [name, value] of Object.entries(target.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => onProgress?.(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else {
        const code = /<Code>([^<]+)<\/Code>/.exec(xhr.responseText)?.[1];
        reject(
          new UploadError(xhr.status, `S3 refused the upload (${code ?? String(xhr.status)})`),
        );
      }
    };
    xhr.onerror = () => {
      reject(new UploadError(0, 'The upload did not reach S3; check your connection and retry'));
    };
    xhr.send(body);
  });

/** Runs `tasks` with at most `limit` in flight; rejects with the first failure. */
export async function runLimited(
  tasks: readonly (() => Promise<void>)[],
  limit: number,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      if (task !== undefined) await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}
