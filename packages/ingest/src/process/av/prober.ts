import {
  MediaConvertServiceException,
  ProbeCommand,
  type MediaConvertClient,
  type ProbeResult,
} from '@aws-sdk/client-mediaconvert';
import { PermanentError } from '../errors.js';

/**
 * MediaConvert's `Probe` (S16b, ADR 0033) behind an interface, so the probe step runs against
 * recorded responses in tests. Probe reads the file at an `s3://` URL with the caller's
 * credentials (checked on the demo account), so the probe function needs `s3:GetObject` on the
 * masters.
 */
export interface MediaProber {
  /** The probe result of the file at `url`; `media-unreadable` when MediaConvert cannot read it. */
  probe(url: string): Promise<ProbeResult>;
}

/** Probe errors that mean the file itself is the problem: retrying cannot help. */
const UNREADABLE = ['UnprocessableEntityException', 'BadRequestException'];

export function mediaConvertProber(client: MediaConvertClient): MediaProber {
  return {
    async probe(url) {
      let response;
      try {
        response = await client.send(new ProbeCommand({ InputFiles: [{ FileUrl: url }] }));
      } catch (error) {
        if (error instanceof MediaConvertServiceException && UNREADABLE.includes(error.name)) {
          throw new PermanentError('media-unreadable', error.message);
        }
        throw error;
      }
      const result = response.ProbeResults?.[0];
      if (result?.Container === undefined) {
        throw new PermanentError('media-unreadable', 'MediaConvert found no media in the file');
      }
      return result;
    },
  };
}
