import { StepEvent, type ExifResult } from './events.js';
import { readExif } from './exif.js';
import { parse, strip, type ProcessDeps } from './handlers.js';
import { runStep, skipped } from './run-step.js';
import { uploadOf } from './steps.js';

/** The exif step (ADR 0025): skipped for anything but images. */
export async function handleExif(deps: ProcessDeps, event: unknown): Promise<ExifResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  const mime = parsed.results.mime?.mime ?? item.mime;
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'exif',
    async () =>
      mime.startsWith('image/')
        ? readExif(deps.store, uploadOf(item, deps.ingestBucket), (message, error) =>
            deps.logger?.warn(message, { error }),
          )
        : skipped<ExifResult>({ exif: null }),
    deps.logger,
  );
  return output;
}
