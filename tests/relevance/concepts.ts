import type { FixtureWork, ImageConcept, SpeechConcept } from './fixture.js';

/**
 * The kit's stand-in for Nova Multimodal Embeddings: a few named directions ("concepts") in a
 * 1,024-d space. A fixture image is its concepts' similarities plus a direction of its own; a
 * query's vector is the normalized sum of the concepts its embedded text names. So "pikes peak"
 * comes out near every mountain photograph, as Nova does on demo (it cannot tell one peak from
 * another, §2.2), and an embedded "wilson" pulls Wilson Peak to the top of the image list.
 */

export const DIMENSION = 1024;

const IMAGE_AXES: Readonly<Record<ImageConcept, number>> = {
  mountain: 1,
  wilson: 2,
  music: 3,
  cat: 4,
  orange: 5,
  fish: 6,
  weapon: 7,
  portrait: 8,
  specimen: 9,
  document: 10,
};

const SPEECH_AXES: Readonly<Record<SpeechConcept, number>> = { fire: 11 };

/** A query with none of the concepts points here, away from every fixture vector. */
const NOWHERE = 0;
/** Each fixture vector's own direction starts here (one axis per image or window). */
const OWN_AXES = 100;

/** Which concepts an embedded query text names. */
const IMAGE_WORDS: readonly (readonly [RegExp, ImageConcept, number])[] = [
  [/\b(peaks?|mountains?|summit)\b/, 'mountain', 1],
  [/\bwilson\b/, 'wilson', 1],
  [/\b(music\w*|folk\w*|banjos?|songs?|singers?)\b/, 'music', 1],
  [/\bcats?\b/, 'cat', 1],
  [/\borange\b/, 'orange', 1],
];
/** "pike" without "peak": the fish, the weapon, and a little of the mountain (§2.1, row 10). */
const PIKE = /\bpike'?s?\b/;

const SPEECH_WORDS: readonly (readonly [RegExp, SpeechConcept])[] = [
  [/\b(fires?|forests?|smoke\w*)\b/, 'fire'],
];

function unit(components: ReadonlyMap<number, number>, own: number): number[] {
  const v = Array.from({ length: DIMENSION }, () => 0);
  let sum = 0;
  for (const [axis, value] of components) {
    v[axis] = value;
    sum += value * value;
  }
  if (sum > 1) throw new Error('fixture similarities must not add up to more than 1');
  v[own] = Math.sqrt(1 - sum);
  return v;
}

function normalized(components: ReadonlyMap<number, number>): number[] {
  const v = Array.from({ length: DIMENSION }, () => 0);
  const length = Math.sqrt([...components.values()].reduce((s, x) => s + x * x, 0));
  if (length === 0) {
    v[NOWHERE] = 1;
    return v;
  }
  for (const [axis, value] of components) v[axis] = value / length;
  return v;
}

/** The image query vector of an embedded text. */
export function imageQueryVector(text: string): number[] {
  const components = new Map<number, number>();
  for (const [pattern, concept, weight] of IMAGE_WORDS) {
    if (pattern.test(text)) components.set(IMAGE_AXES[concept], weight);
  }
  if (PIKE.test(text) && !components.has(IMAGE_AXES.mountain)) {
    components.set(IMAGE_AXES.fish, 1);
    components.set(IMAGE_AXES.weapon, 1);
    components.set(IMAGE_AXES.mountain, 1);
  }
  return normalized(components);
}

/** The transcript query vector of an embedded text. */
export function speechQueryVector(text: string): number[] {
  const components = new Map<number, number>();
  for (const [pattern, concept] of SPEECH_WORDS) {
    if (pattern.test(text)) components.set(SPEECH_AXES[concept], 1);
  }
  return normalized(components);
}

/** The vector of fixture image number `n` (its own axis is `OWN_AXES + n`). */
export function imageVector(image: NonNullable<FixtureWork['image']>, n: number): number[] {
  const components = new Map<number, number>();
  for (const [concept, value] of Object.entries(image) as [ImageConcept, number][]) {
    components.set(IMAGE_AXES[concept], value);
  }
  return unit(components, OWN_AXES + n);
}

/** The vector of fixture transcript window number `n`. */
export function windowVector(
  concepts: Partial<Record<SpeechConcept, number>> | undefined,
  n: number,
): number[] {
  const components = new Map<number, number>();
  for (const [concept, value] of Object.entries(concepts ?? {}) as [SpeechConcept, number][]) {
    components.set(SPEECH_AXES[concept], value);
  }
  return unit(components, OWN_AXES + n);
}
