import { handleFinalize } from '../process/handlers.js';
import { logger, processDeps, withKeys } from './deps.js';
import { nudgeRelay } from './nudge.js';

/**
 * The ingest-finalize Lambda: finalize and mark-failed, one transaction each (ADR 0025), then a
 * nudge so a finished file set's `file-set-added` event goes out at once.
 */
export const handler = (event: unknown) =>
  withKeys(async () => {
    const result = await handleFinalize({ db: processDeps().db, logger }, event);
    await nudgeRelay();
    return result;
  });
