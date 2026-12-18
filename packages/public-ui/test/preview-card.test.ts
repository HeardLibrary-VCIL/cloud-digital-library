// @vitest-environment node
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { previewCard, previewCardOf, withPreviewCard } from '../scripts/preview-card.js';

const root = join(import.meta.dirname, '..');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');
const demoSite: unknown = JSON.parse(
  readFileSync(join(root, 'examples', 'demo.site.json'), 'utf8'),
);
const IMAGE = 'https://host.example/iiif/3/fs/full/1200,/0/default.jpg';

function transform(env: NodeJS.ProcessEnv): string {
  const hook = previewCard(env).transformIndexHtml as (html: string) => string;
  return hook(indexHtml);
}

describe('the link-preview card', () => {
  it('takes the name from theme.json and the hero title and description from site.json', () => {
    expect(previewCardOf(demoSite, { name: 'CU Boulder Digital Library' }, IMAGE)).toEqual({
      name: 'CU Boulder Digital Library',
      title: 'Explore our digital collections',
      description: 'Photographs, posters and books from our special collections, free to explore.',
      image: IMAGE,
    });
    expect(previewCardOf({ tagline: 'Maps and more' }, {})).toEqual({
      name: 'Cloud Digital Library',
      title: 'Maps and more',
      description: 'Photographs, posters and books from our special collections, free to explore.',
      image: undefined,
    });
    expect(() => previewCardOf({}, {}, 'http://host/x.jpg')).toThrow(/https/);
  });

  it('writes the title, description and Open Graph tags into index.html, escaped', () => {
    const html = withPreviewCard(indexHtml, {
      name: 'A & B "Library"',
      title: 'Explore <ours>',
      description: 'Free to explore.',
      image: IMAGE,
    });
    expect(html).toContain('<title>A &amp; B &quot;Library&quot;</title>');
    expect(html).toContain('<meta name="description" content="Free to explore." />');
    expect(html).toContain(
      '<meta property="og:site_name" content="A &amp; B &quot;Library&quot;" />',
    );
    expect(html).toContain('<meta property="og:title" content="Explore &lt;ours&gt;" />');
    expect(html).toContain(`<meta property="og:image" content="${IMAGE}" />`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(html.indexOf('og:type')).toBeLessThan(html.indexOf('</head>'));
    expect(html).not.toContain('Digital collections</title>');
  });

  it('applies only when the build is given a deployment file', () => {
    expect(transform({})).toBe(indexHtml);
    const dir = mkdtempSync(join(tmpdir(), 'cdl-preview-'));
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({ name: 'Example Library' }));
    const html = transform({
      PUBLIC_UI_THEME: join(dir, 'theme.json'),
      PUBLIC_UI_SITE: join(root, 'examples', 'demo.site.json'),
      PUBLIC_UI_PREVIEW_IMAGE: IMAGE,
    });
    expect(html).toContain('<title>Example Library</title>');
    expect(html).toContain('content="Explore our digital collections"');
    expect(html).toContain(`content="${IMAGE}"`);
  });
});

describe('robots.txt', () => {
  it('lets search engines index the site (missing pages say noindex themselves)', () => {
    expect(readFileSync(join(root, 'public', 'robots.txt'), 'utf8')).toBe(
      'User-agent: *\nAllow: /\n',
    );
  });
});
