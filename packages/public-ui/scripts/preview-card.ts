import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/**
 * The site-wide link-preview card. Link unfurlers (Slack, Teams, iMessage) read `index.html`
 * without running JavaScript, so a single-page app gives every shared link the same card: the
 * deployment's name, its home page title, description and one image, as `<title>`, a
 * description and Open Graph tags. The build writes them when it is given the deployment's
 * files, the same variables the dev server reads:
 *
 * - `PUBLIC_UI_THEME=<theme.json>`: the name (default "Cloud Digital Library");
 * - `PUBLIC_UI_SITE=<site.json>`: `hero.title` (else the tagline) and `description`;
 * - `PUBLIC_UI_PREVIEW_IMAGE=<https URL>`: the image, e.g. the hero's IIIF image at 1200 px.
 *
 * Without any of them `index.html` stays as it is. Once the site runs, it sets each page's own
 * title and description in the browser.
 */
export interface PreviewCard {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly image?: string | undefined;
}

const DEFAULTS = {
  name: 'Cloud Digital Library',
  tagline: 'Digital collections',
  description: 'Photographs, posters and books from our special collections, free to explore.',
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The card from parsed `site.json` and `theme.json` content (anything else is ignored). */
export function previewCardOf(site: unknown, theme: unknown, image?: string): PreviewCard {
  const siteFile = objectOf(site);
  const name = text(objectOf(theme)['name']) ?? DEFAULTS.name;
  if (image !== undefined && !/^https:\/\/\S+$/.test(image)) {
    throw new Error(`PUBLIC_UI_PREVIEW_IMAGE must be an https:// URL, not "${image}"`);
  }
  return {
    name,
    title: text(objectOf(siteFile['hero'])['title']) ?? text(siteFile['tagline']) ?? name,
    description: text(siteFile['description']) ?? DEFAULTS.description,
    image,
  };
}

const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** `index.html` with the card: its `<title>` replaced, the meta tags added at the end of `<head>`. */
export function withPreviewCard(html: string, card: PreviewCard): string {
  const meta = (attribute: 'name' | 'property', key: string, value: string) =>
    `    <meta ${attribute}="${key}" content="${escape(value)}" />`;
  const tags = [
    meta('name', 'description', card.description),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', card.name),
    meta('property', 'og:title', card.title),
    meta('property', 'og:description', card.description),
    ...(card.image !== undefined ? [meta('property', 'og:image', card.image)] : []),
    meta('name', 'twitter:card', card.image !== undefined ? 'summary_large_image' : 'summary'),
  ];
  if (!/<title>[^<]*<\/title>/.test(html) || !html.includes('</head>')) {
    throw new Error('index.html needs a <title> and a </head>');
  }
  return html
    .replace(/<title>[^<]*<\/title>/, `<title>${escape(card.name)}</title>`)
    .replace('</head>', `${tags.join('\n')}\n  </head>`);
}

/** The Vite plugin: adds the card when the environment names any of the deployment's files. */
export function previewCard(env: NodeJS.ProcessEnv = process.env): Plugin {
  const siteFile = env['PUBLIC_UI_SITE'];
  const themeFile = env['PUBLIC_UI_THEME'];
  const image = env['PUBLIC_UI_PREVIEW_IMAGE'];
  const read = (file: string | undefined): unknown =>
    file === undefined
      ? undefined
      : JSON.parse(readFileSync(resolve(env['INIT_CWD'] ?? '.', file), 'utf8'));
  return {
    name: 'cdl-public-preview-card',
    transformIndexHtml(html) {
      if (siteFile === undefined && themeFile === undefined && image === undefined) return html;
      return withPreviewCard(html, previewCardOf(read(siteFile), read(themeFile), image));
    },
  };
}
