import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collection, FakeAdminApi, fileSet, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

const viewport = {
  zoomBy: vi.fn(),
  applyConstraints: vi.fn(),
  goHome: vi.fn(),
  getRotation: vi.fn(() => 0),
  setRotation: vi.fn(),
  getZoom: vi.fn(() => 1),
  viewportToImageZoom: vi.fn((zoom: number) => zoom * 0.5),
};
const handlers = new Map<string, (event: { zoom?: number }) => void>();

vi.mock('openseadragon', () => ({
  default: vi.fn(() => ({
    addHandler: vi.fn((name: string, handler: (event: { zoom?: number }) => void) => {
      handlers.set(name, handler);
    }),
    destroy: vi.fn(),
    viewport,
  })),
}));

/** hls.js needs Media Source Extensions, which jsdom lacks: a recording stand-in. */
const hls = vi.hoisted(() => ({
  players: [] as { source?: string; media?: HTMLMediaElement; destroyed: boolean }[],
}));
vi.mock('hls.js/light', () => ({
  default: class {
    static readonly Events = { ERROR: 'hlsError' };
    static isSupported = () => true;
    readonly player: { source?: string; media?: HTMLMediaElement; destroyed: boolean } = {
      destroyed: false,
    };
    constructor() {
      hls.players.push(this.player);
    }
    on = vi.fn();
    loadSource(source: string) {
      this.player.source = source;
    }
    attachMedia(media: HTMLMediaElement) {
      this.player.media = media;
    }
    destroy() {
      this.player.destroyed = true;
    }
  },
}));
// jsdom does not load media.
Object.assign(HTMLMediaElement.prototype, { load: () => undefined });

function apiWithWork() {
  const api = new FakeAdminApi();
  api.addWork(
    work({ id: IDS.w1, accessionNumber: 'RBK-0001', title: 'The wonderful Wizard of Oz' }),
  );
  api.fileSets.set(IDS.w1, [
    fileSet({ id: IDS.f1, rank: 1, label: 'Front cover', width: 2430, height: 3000 }),
    fileSet({ id: IDS.f2, rank: 2, label: 'Title page' }),
    fileSet({ id: IDS.f3, rank: 3, label: 'Back cover', status: 'processing', hasImage: false }),
  ]);
  return api;
}

const labelsIn = (list: HTMLElement) =>
  within(list)
    .getAllByRole('listitem')
    .map((item) => {
      const image = within(item).getByRole('img');
      return image.getAttribute('alt') ?? image.getAttribute('aria-label') ?? '';
    });

describe('work editor: Structure', () => {
  // dnd-kit measures rows; jsdom lays nothing out, so stack the list items 60 px apart.
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
  afterEach(() => {
    rect.mockReset();
  });

  it('shows the running time of video and audio file sets', async () => {
    const api = new FakeAdminApi();
    api.addWork(work({ id: IDS.w1, accessionNumber: 'FLM-0001', title: 'Boulder in 1912' }));
    api.fileSets.set(IDS.w1, [
      fileSet({
        id: IDS.f1,
        label: 'Reel 1',
        mime: 'video/mp4',
        mediaKind: 'video',
        size: 2048,
        width: 640,
        height: 360,
        durationMs: 3_725_000,
      }),
    ]);
    renderApp(`/works/${IDS.w1}?tab=structure`, api);
    expect(await screen.findByText('FS-00f1 · 2.0 KB · 640×360 · 1:02:05')).toBeInTheDocument();
  });

  it('reorders with the keyboard on a drag handle and announces each step', async () => {
    rect.mockImplementation(function (this: Element) {
      const items = this.closest('ol')?.querySelectorAll(':scope > li');
      const index = items ? [...items].indexOf(this) : -1;
      const top = index < 0 ? 0 : index * 60;
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 600,
        bottom: top + 56,
        width: 600,
        height: 56,
        toJSON: () => ({}),
      };
    });
    const api = apiWithWork();
    const { container } = renderApp(`/works/${IDS.w1}?tab=structure`, api);
    const handle = await screen.findByRole('button', { name: 'Reorder Front cover' });
    expect(handle).toHaveAttribute('aria-roledescription', 'sortable');
    expect(await axeViolations(container)).toEqual([]);

    handle.focus();
    fireEvent.keyDown(handle, { code: 'Space' });
    await screen.findByText('Picked up Front cover, position 1 of 3.');
    fireEvent.keyDown(document, { code: 'ArrowDown' });
    await screen.findByText('Front cover moved to position 2 of 3.');
    fireEvent.keyDown(document, { code: 'Space' });
    await screen.findByText('Front cover dropped at position 2 of 3.');

    const list = screen.getByRole('list', { name: 'Access files in order' });
    await waitFor(() => {
      expect(labelsIn(list)).toEqual([
        'Thumbnail of Title page',
        'Thumbnail of Front cover',
        'Thumbnail of Back cover',
      ]);
    });
    expect(screen.getByText('moved from 1')).toBeInTheDocument();
    expect(screen.getByText('Order changed: “Front cover” is now position 2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save order' }));
    await screen.findByText('Saved the new order.');
    expect(api.requestsTo('PUT', `/works/${IDS.w1}/file-sets/order`)[0]?.body).toEqual({
      role: 'A',
      fileSetIds: [IDS.f2, IDS.f1, IDS.f3],
    });
  });

  it('keeps focus on the other move button at the ends and can reset the order', async () => {
    renderApp(`/works/${IDS.w1}?tab=structure`, apiWithWork());
    await userEvent.click(await screen.findByRole('button', { name: 'Move Title page up' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Move Title page down' })).toHaveFocus();
    });
    expect(screen.getByRole('button', { name: 'Move Title page up' })).toBeDisabled();
    expect(screen.getByText('Title page is now position 1 of 3.')).toBeInTheDocument();
    expect(screen.getByText('Processing')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Reset order' }));
    expect(screen.queryByRole('button', { name: 'Save order' })).toBeNull();
    const list = screen.getByRole('list', { name: 'Access files in order' });
    expect(labelsIn(list)[0]).toBe('Thumbnail of Front cover');
  });

  it('shows counts per role, an empty role, and no reorder controls for viewers', async () => {
    const { container } = renderApp(`/works/${IDS.w1}?tab=structure`, apiWithWork().as('viewer'));
    expect(await screen.findByRole('button', { name: 'Access 3' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByRole('button', { name: /^Reorder / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Preservation 0' }));
    expect(await screen.findByText('No preservation files')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('offers a reload when the work changed elsewhere', async () => {
    const api = apiWithWork();
    renderApp(`/works/${IDS.w1}?tab=structure`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Move Front cover down' }));
    const current = api.works.get(IDS.w1);
    if (current) api.works.set(IDS.w1, { ...current, version: 2 });
    await userEvent.click(screen.getByRole('button', { name: 'Save order' }));
    expect(await screen.findByText('This work changed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });
});

describe('work editor: Viewer', () => {
  it('pages through the images with the strip and previous/next, with labelled controls', async () => {
    const { container } = renderApp(`/works/${IDS.w1}?tab=viewer`, apiWithWork());
    expect(
      await screen.findByRole('img', { name: 'Zoomable image: Front cover' }),
    ).toBeInTheDocument();
    expect(screen.getByText('1 / 2 · Front cover')).toBeInTheDocument();
    expect(screen.getByText('FS-00f1 · 2430×3000 · IIIF Image API 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous image' })).toBeDisabled();
    const strip = screen.getByRole('list', { name: 'Images' });
    // Only access files with an image pyramid are shown.
    expect(within(strip).getAllByRole('button')).toHaveLength(2);
    expect(within(strip).getByRole('button', { name: 'Front cover (1 of 2)' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Next image' }));
    expect(screen.getByRole('img', { name: 'Zoomable image: Title page' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next image' })).toBeDisabled();
    await userEvent.click(within(strip).getByRole('button', { name: 'Front cover (1 of 2)' }));
    expect(screen.getByText('1 / 2 · Front cover')).toBeInTheDocument();

    handlers.get('zoom')?.({ zoom: 2.84 });
    expect(await screen.findByText('142%')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(viewport.zoomBy).toHaveBeenCalledWith(1.5);
    await userEvent.click(screen.getByRole('button', { name: 'Rotate 90° clockwise' }));
    expect(viewport.setRotation).toHaveBeenCalledWith(90);
    await userEvent.click(screen.getByRole('button', { name: 'Fit to view' }));
    expect(viewport.goHome).toHaveBeenCalled();

    handlers.get('open-failed')?.({});
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The image service could not open this image.',
    );
  });

  it("shows a PDF page by page after the work's images, with its download", async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [
      fileSet({ id: IDS.f1, rank: 1, label: 'Front cover', width: 2430, height: 3000 }),
      fileSet({
        id: IDS.f2,
        rank: 2,
        label: 'Ledger',
        mediaKind: 'pdf',
        mime: 'application/pdf',
        pageCount: 3,
        width: 2550,
        height: 3300,
        delivery: { captions: [], download: '/media/aa/bb/ledger/LEDGER-1.pdf' },
      }),
    ]);
    const page = (seq: number, status: 'complete' | 'pending') => ({
      id: `0199c5a4-7e1f-7c3a-9d2e-00000000a00${String(seq)}`,
      seq,
      label: seq === 1 ? 'i' : `p. ${String(seq)}`,
      width: 2550,
      height: 3300,
      status,
      textEngine: null,
    });
    api.pages.set(IDS.f2, [page(1, 'complete'), page(2, 'complete'), page(3, 'pending')]);
    const { container } = renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    const strip = await screen.findByRole('list', { name: 'Images' });
    // The image, then the PDF's finished pages (its own cover is not shown twice).
    expect(
      within(strip)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Front cover (1 of 3)', 'Ledger, i (2 of 3)', 'Ledger, p. 2 (3 of 3)']);
    await userEvent.click(within(strip).getByRole('button', { name: 'Ledger, p. 2 (3 of 3)' }));
    expect(screen.getByRole('img', { name: 'Zoomable image: Ledger, p. 2' })).toBeInTheDocument();
    expect(screen.getByText(/PDF, 3 pages · 2550×3300/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download PDF' })).toHaveAttribute(
      'href',
      '/media/aa/bb/ledger/LEDGER-1.pdf',
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it('plays video and audio file sets through hls.js, with poster and captions', async () => {
    hls.players.length = 0;
    const api = new FakeAdminApi();
    api.addWork(work({ id: IDS.w1, accessionNumber: 'FLM-0001', title: 'Boulder in 1912' }));
    const stream = (id: string) => `/media/${id}/hls/index.m3u8`;
    api.fileSets.set(IDS.w1, [
      fileSet({
        id: IDS.f1,
        rank: 1,
        label: 'Reel 1',
        width: 640,
        height: 360,
        mediaKind: 'video',
        durationMs: 754_000,
        delivery: {
          hls: stream(IDS.f1),
          captions: [{ language: 'en', path: `/media/${IDS.f1}/captions/en.vtt` }],
        },
      }),
      fileSet({
        id: IDS.f2,
        rank: 2,
        label: 'Interview',
        hasImage: false,
        width: null,
        height: null,
        mediaKind: 'audio',
        durationMs: 61_000,
        delivery: { hls: stream(IDS.f2), captions: [] },
      }),
      // Not streamed yet: nothing to play.
      fileSet({ id: IDS.f3, rank: 3, hasImage: false, mediaKind: 'video', status: 'processing' }),
    ]);
    const { container } = renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    const video = await screen.findByLabelText('Video: Reel 1');
    expect(screen.getByText('FS-00f1 · 12:34 · 640×360 · HLS')).toBeInTheDocument();
    expect(video).toHaveAttribute('poster', `/iiif/3/${IDS.f1}/full/!1600,1600/0/default.jpg`);
    expect(video.querySelector('track')).toHaveAttribute('label', 'Captions (English)');
    await waitFor(() => {
      expect(hls.players[0]?.source).toBe(stream(IDS.f1));
    });
    expect(hls.players[0]?.media).toBe(video);
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    const strip = screen.getByRole('list', { name: 'Images' });
    expect(within(strip).getAllByRole('button')).toHaveLength(2);
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Next item' }));
    const audio = await screen.findByLabelText('Audio: Interview');
    expect(audio).not.toHaveAttribute('poster');
    expect(screen.getByText('FS-00f2 · 1:01 · HLS')).toBeInTheDocument();
    await waitFor(() => {
      expect(hls.players[1]?.source).toBe(stream(IDS.f2));
    });
    expect(hls.players[0]?.destroyed).toBe(true);
  });

  it('shows the text of the PDF page on the stage, and says when it has none (S16e)', async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [
      fileSet({
        id: IDS.f2,
        rank: 1,
        label: 'Programme',
        mediaKind: 'pdf',
        mime: 'application/pdf',
        pageCount: 2,
        delivery: { captions: [] },
      }),
    ]);
    const pageId = (seq: number) => `0199c5a4-7e1f-7c3a-9d2e-00000000b00${String(seq)}`;
    api.pages.set(IDS.f2, [
      {
        id: pageId(1),
        seq: 1,
        label: 'p. 1',
        width: 2550,
        height: 3300,
        status: 'complete',
        textEngine: 'textract:DetectDocumentText',
      },
      {
        id: pageId(2),
        seq: 2,
        label: 'p. 2',
        width: 2550,
        height: 3300,
        status: 'complete',
        textEngine: null,
      },
    ]);
    api.pageTexts.set(`${IDS.f2}/1`, {
      pageId: pageId(1),
      seq: 1,
      label: 'p. 1',
      width: 2550,
      height: 3300,
      engine: 'textract:DetectDocumentText',
      text: 'CHAUTAUQUA ASSEMBLY OF COLORADO\nProgramme for the opening week, July 1898.',
      words: [
        [302, 327, 536, 61, 'CHAUTAUQUA', 99.9],
        [860, 327, 400, 61, 'ASSEMBLY', 99.6],
      ],
      confidence: 98.6,
      updatedAt: '2026-10-11T12:00:00.000Z',
    });
    const { container } = renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    const panel = await screen.findByRole('region', { name: 'Page text' });
    const text = await within(panel).findByRole('region', { name: 'Text of p. 1' });
    expect(text).toHaveTextContent(
      'CHAUTAUQUA ASSEMBLY OF COLORADO Programme for the opening week',
    );
    expect(
      within(panel).getByText(
        'p. 1 · Read by OCR (Amazon Textract) · 2 words · 99% mean confidence',
      ),
    ).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Next image' }));
    expect(
      await within(screen.getByRole('region', { name: 'Page text' })).findByText(
        'No text was read from this page.',
      ),
    ).toBeInTheDocument();
  });

  it('shows a multi-page TIFF page by page, without a download or text (S16h)', async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [
      fileSet({
        id: IDS.f1,
        rank: 1,
        label: 'Album',
        mediaKind: 'image',
        mime: 'image/tiff',
        pageCount: 2,
        width: 1200,
        height: 1600,
      }),
    ]);
    api.pages.set(
      IDS.f1,
      [1, 2].map((seq) => ({
        id: `0199c5a4-7e1f-7c3a-9d2e-00000000b00${String(seq)}`,
        seq,
        label: `p. ${String(seq)}`,
        width: 1200,
        height: 1600,
        status: 'complete' as const,
        textEngine: null,
      })),
    );
    renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    const strip = await screen.findByRole('list', { name: 'Images' });
    // Its pages, not the file set's own image (the cover).
    expect(
      within(strip)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Album, p. 1 (1 of 2)', 'Album, p. 2 (2 of 2)']);
    expect(screen.getByText(/TIFF, 2 pages · 1200×1600/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download PDF' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Page text|no text/i)).not.toBeInTheDocument();
  });

  it('says when a work has no images', async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [fileSet({ id: IDS.f1, hasImage: false })]);
    renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    expect(await screen.findByText('This work has no images yet')).toBeInTheDocument();
  });
});

describe('work editor: Collections', () => {
  function apiWithCollections() {
    const api = apiWithWork();
    api.addCollection(collection({ id: IDS.c1, title: 'Colorado in Photochrom', published: true }));
    api.memberships.set(IDS.c1, new Set([IDS.w1]));
    return api;
  }

  it('lists memberships with their published state and removes one', async () => {
    const api = apiWithCollections();
    const { container } = renderApp(`/works/${IDS.w1}?tab=collections`, api);
    const table = await screen.findByRole('table', { name: 'Collections of this work' });
    expect(await within(table).findByText('Published')).toBeInTheDocument();
    expect(screen.getByText('In 1 collection')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'Colorado in Photochrom' })).toHaveAttribute(
      'href',
      `/collections/${IDS.c1}`,
    );
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(
      screen.getByRole('button', { name: 'Remove from Colorado in Photochrom' }),
    );
    expect(await screen.findByText('Removed from Colorado in Photochrom.')).toBeInTheDocument();
    expect(api.requestsTo('DELETE', `/collections/${IDS.c1}/works/${IDS.w1}`)).toHaveLength(1);
    expect(await screen.findByText('Not in any collection')).toBeInTheDocument();
  });

  it('filters the picker as the editor types and leaves out current collections', async () => {
    const api = apiWithCollections();
    api.addCollection(collection({ id: IDS.c2, title: "Children's Books, 1900-1924" }));
    renderApp(`/works/${IDS.w1}?tab=collections`, api);
    const picker = await screen.findByRole('combobox', { name: 'Add to collection' });
    await userEvent.type(picker, 'chil');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getAllByRole('option')).toHaveLength(1);
    expect(within(listbox).getByRole('option', { name: /Children's Books/ })).toBeInTheDocument();
    await userEvent.click(within(listbox).getByRole('option', { name: /Children's Books/ }));
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
    // Typing over the choice drops it, so Add never adds a collection the field no longer shows.
    await userEvent.type(picker, 'x');
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    await userEvent.clear(picker);
    await userEvent.type(picker, 'books');
    await userEvent.click(await screen.findByRole('option', { name: /Children's Books/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText("Added to Children's Books, 1900-1924.")).toBeInTheDocument();
    expect(api.requestsTo('PUT', `/collections/${IDS.c2}/works/${IDS.w1}`)).toHaveLength(1);
  });

  it('is read-only for viewers', async () => {
    renderApp(`/works/${IDS.w1}?tab=collections`, apiWithCollections().as('viewer'));
    expect(await screen.findByRole('link', { name: 'Colorado in Photochrom' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Add to collection' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove from/ })).toBeNull();
  });
});

describe('work editor: History', () => {
  function apiWithHistory() {
    const api = apiWithWork();
    const base = { visibility: 'public', published: false };
    const mods1 = {
      titleInfo: [{ title: 'Marshall Pass, Colorado' }],
      originInfo: { dateCreated: '1899' },
    };
    const mods3 = { ...mods1, abstract: ['A narrow-gauge train at the summit.'] };
    api.revisions.set(IDS.w1, [
      {
        version: 3,
        createdAt: '2026-10-09T14:04:00.000Z',
        createdBy: 'demo-admin',
        snapshot: { ...base, published: true, mods: mods3 },
      },
      {
        version: 2,
        createdAt: '2026-10-09T13:38:00.000Z',
        createdBy: 'demo-editor',
        snapshot: { ...base, mods: mods1 },
      },
      {
        version: 1,
        createdAt: '2026-10-09T13:03:00.000Z',
        createdBy: 'demo-editor',
        snapshot: { ...base, mods: mods1 },
      },
    ]);
    return api;
  }

  it('shows a timeline and the newest version’s field changes', async () => {
    const { container } = renderApp(`/works/${IDS.w1}?tab=history`, apiWithHistory());
    const versions = await screen.findByRole('navigation', { name: 'Versions' });
    const items = within(versions).getAllByRole('button');
    expect(items.map((b) => b.textContent)).toEqual([
      expect.stringContaining('Published; added abstract'),
      expect.stringContaining('Saved without field changes'),
      expect.stringContaining('Created'),
    ]);
    expect(items[0]).toHaveAttribute('aria-current', 'true');
    expect(
      screen.getByRole('heading', { name: 'Version 3 compared with version 2' }),
    ).toBeInTheDocument();
    const changes = screen.getByRole('list', { name: 'Changes' });
    expect(
      within(changes)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringMatching(/Changed: published.*false.*true/),
      expect.stringMatching(/Added: abstract\[1\].*A narrow-gauge train at the summit\./),
    ]);
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Show 3 unchanged fields' }));
    expect(screen.getByRole('list', { name: 'Unchanged fields' })).toHaveTextContent(
      'titleInfo[1].title',
    );
  });

  it('switches versions and views: no changes, created, full record and MODS XML', async () => {
    renderApp(`/works/${IDS.w1}?tab=history`, apiWithHistory());
    const versions = await screen.findByRole('navigation', { name: 'Versions' });
    await userEvent.click(within(versions).getByRole('button', { name: /Version 2/ }));
    expect(screen.getByText(/No catalog fields changed in this version/)).toBeInTheDocument();

    await userEvent.click(within(versions).getByRole('button', { name: /Version 1/ }));
    expect(screen.getByRole('heading', { name: 'Version 1, as created' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Changes' })).getAllByRole('listitem'),
    ).toHaveLength(4);

    await userEvent.click(screen.getByRole('button', { name: 'Full record' }));
    expect(screen.getByRole('list', { name: 'Full record' })).toHaveTextContent(
      'originInfo.dateCreated1899',
    );
    await userEvent.click(screen.getByRole('button', { name: 'MODS XML' }));
    expect(screen.getByLabelText('MODS XML')).toHaveTextContent(
      '<title>Marshall Pass, Colorado</title>',
    );
  });

  it('says when the history cannot be loaded', async () => {
    const api = apiWithWork();
    const fetch = api.fetch.bind(api);
    api.fetch = (request: Request) =>
      new URL(request.url).pathname.endsWith('/revisions')
        ? Promise.resolve(new Response(null, { status: 500 }))
        : fetch(request);
    renderApp(`/works/${IDS.w1}?tab=history`, api);
    expect(await screen.findByText('The history could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
