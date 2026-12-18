/** hls.js's light build (no subtitles, EME or CMCD) has the full build's API; its export map names no types. */
declare module 'hls.js/light' {
  export * from 'hls.js';
  export { default } from 'hls.js';
}
