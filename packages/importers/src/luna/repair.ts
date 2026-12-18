/**
 * Some LUNA audio files start with NUL bytes (a blanked tag) before their first MPEG audio
 * frame, so no content sniffer recognises them. The number of such leading bytes when what
 * follows is an MPEG frame header or an ID3 tag (0 otherwise); dropping them changes no audio.
 */
export function leadingPadding(head: Uint8Array): number {
  let n = 0;
  while (n < head.length && head[n] === 0) n += 1;
  if (n === 0 || n + 3 > head.length) return 0;
  const [a = 0, b = 0, c = 0] = head.subarray(n, n + 3);
  const frameSync = a === 0xff && (b & 0xe0) === 0xe0;
  const id3 = a === 0x49 && b === 0x44 && c === 0x33;
  return frameSync || id3 ? n : 0;
}
