import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Me } from '../src/api/client.js';
import {
  batch,
  batchRow,
  collection,
  exportJob,
  FakeAdminApi,
  fileSet,
  IDS,
  importJob,
  work,
} from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

/**
 * Slice U8: axe (WCAG 2.2 A/AA) on every route and work tab, loaded with data, for each role
 * that sees a different screen. The screen tests check states in detail; this sweep catches a
 * page that no test renders. Colour contrast is checked in a real browser by the e2e tests.
 */

// jsdom has no canvas for the deep-zoom viewer.
vi.mock('openseadragon', () => ({
  default: vi.fn(() => ({ addHandler: vi.fn(), destroy: vi.fn(), viewport: {} })),
}));

function seededApi(role: Me['role']) {
  const api = new FakeAdminApi().as(role);
  api.addWork(work({ id: IDS.w1, accessionNumber: 'PHC-0007', title: 'Marshall Pass, Colorado' }));
  api.addWork(work({ id: IDS.w2, accessionNumber: 'WPA-0007', title: 'Don’t kill our wild life' }));
  api.fileSets.set(IDS.w1, [
    fileSet({ id: IDS.f1, rank: 1, label: 'Front cover' }),
    fileSet({ id: IDS.f2, rank: 2, label: 'Title page' }),
  ]);
  api.addCollection(collection({ id: IDS.c1, title: 'Peaks of the West' }));
  api.memberships.set(IDS.c1, new Set([IDS.w1]));
  api.batches.set(IDS.b1, {
    ...batch({ id: IDS.b1, label: 'More Colorado photochroms', status: 'invalid' }),
    rowCount: 2,
    okCount: 1,
    errorCount: 1,
  });
  api.batchRows.set(IDS.b1, [
    batchRow({ row: 2, status: 'valid' }),
    batchRow({
      row: 3,
      status: 'invalid',
      errors: [
        { code: 'metadata-invalid', message: 'must be an EDTF date', row: 3, column: 'date' },
      ],
    }),
  ]);
  api.exports.set(IDS.e1, exportJob({ id: IDS.e1, status: 'completed', workCount: 2 }));
  api.imports.set(
    IDS.i1,
    importJob({ id: IDS.i1, label: 'Corrected dates', status: 'completed', rowCount: 1 }),
  );
  return api;
}

/** Each route with its page heading and a text that shows the data has loaded. */
const PAGES: readonly { path: string; heading: string | RegExp; loaded: string | RegExp }[] = [
  { path: '/', heading: /^Good (morning|afternoon|evening)/, loaded: 'Peaks of the West' },
  { path: '/works', heading: 'Works', loaded: 'PHC-0007' },
  { path: '/works/new', heading: 'Create work', loaded: /Accession number/ },
  { path: `/works/${IDS.w1}`, heading: 'Marshall Pass, Colorado', loaded: /Title/ },
  {
    path: `/works/${IDS.w1}?tab=structure`,
    heading: 'Marshall Pass, Colorado',
    loaded: 'Title page',
  },
  {
    path: `/works/${IDS.w1}?tab=viewer`,
    heading: 'Marshall Pass, Colorado',
    loaded: /Front cover/,
  },
  {
    path: `/works/${IDS.w1}?tab=collections`,
    heading: 'Marshall Pass, Colorado',
    loaded: 'Peaks of the West',
  },
  { path: `/works/${IDS.w1}?tab=history`, heading: 'Marshall Pass, Colorado', loaded: /Version 1/ },
  { path: '/collections', heading: 'Collections', loaded: 'Peaks of the West' },
  { path: '/collections/new', heading: 'Create collection', loaded: /Title/ },
  { path: `/collections/${IDS.c1}`, heading: 'Peaks of the West', loaded: 'PHC-0007' },
  { path: '/batches', heading: 'Batches', loaded: 'More Colorado photochroms' },
  { path: `/batches/${IDS.b1}`, heading: 'More Colorado photochroms', loaded: /must be an EDTF/ },
  { path: '/exports', heading: 'Exports', loaded: 'Ready' },
  { path: '/imports', heading: 'Imports', loaded: 'Corrected dates' },
  { path: `/imports/${IDS.i1}`, heading: 'Corrected dates', loaded: /Summary/ },
  { path: '/no-such-page', heading: 'Page not found', loaded: 'Go to works' },
];

describe.each(['editor', 'viewer'] as const)('every page as %s', (role) => {
  it.each(PAGES)('$path has no axe violations', async ({ path, heading, loaded }) => {
    const { container } = renderApp(path, seededApi(role));
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
    expect((await screen.findAllByText(loaded)).length).toBeGreaterThan(0);
    expect(await axeViolations(container)).toEqual([]);
  });
});
