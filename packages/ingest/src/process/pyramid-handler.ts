import { choosePoster } from './av/poster.js';
import { StepEvent, type PyramidResult } from './events.js';
import { parse, strip, type ProcessDeps } from './handlers.js';
import { pyramidStep, type PyramidDeps } from './pyramid.js';
import { runStep } from './run-step.js';

/**
 * The pyramid step (ADR 0026), from the master the master step wrote; for a video's access file
 * the poster step (S16b, ADR 0033), from the frame capture `choosePoster` picks. Either way the
 * pyramid is the file set's own image, at its own id.
 */
export async function handlePyramid(
  deps: Omit<ProcessDeps, 'ingestBucket'> &
    Omit<PyramidDeps, 'store'> & { readonly mastersBucket: string },
  event: unknown,
): Promise<PyramidResult> {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  if (item.role === 'A' && item.workType === 'video') {
    const collect = parsed.results.collect;
    if (collect === undefined) throw new Error('The poster step needs the collect result');
    const { output } = await runStep(
      deps.db,
      item.fileSetId,
      'poster',
      async () => {
        const key = await choosePoster(
          deps.store,
          deps.derivativesBucket,
          collect.frames,
          collect.hls.durationMs,
        );
        deps.logger?.info('Poster chosen', { key });
        return pyramidStep(deps, item.fileSetId, { bucket: deps.derivativesBucket, key });
      },
      deps.logger,
    );
    return output;
  }
  const master = parsed.results.master;
  if (master === undefined) throw new Error('The pyramid step needs the master result');
  if (item.role !== 'A' || item.workType !== 'image') {
    throw new Error('Pyramids are made for access files of image and video works only');
  }
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'pyramid',
    () =>
      pyramidStep(deps, item.fileSetId, {
        bucket: deps.mastersBucket,
        key: master.key,
        ...(master.versionId !== null ? { versionId: master.versionId } : {}),
      }),
    deps.logger,
  );
  return output;
}
