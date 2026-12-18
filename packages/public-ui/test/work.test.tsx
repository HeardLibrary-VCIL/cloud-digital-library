import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { pageFromParam, spreadOf, startFromParam, turnTo } from '../src/pages/work/manifest.js';
import { FakePublicApi, FIXTURES, notFound, resuming } from './fake-api.js';
import { players, support } from './hls-mock.js';
import { viewers } from './openseadragon-mock.js';
import { axeViolations, renderSite } from './render.js';

const IMAGE = FIXTURES.workImage;
const BOOK = FIXTURES.workBook;
const IIIF = 'https://api.example.org/iiif/3';
const MANIFESTS = 'https://api.example.org/api/v1/iiif/manifests';

/** The file set behind each page of the book fixture, in order. */
const bookFileSets = FIXTURES.manifestBook.items.map(
  (canvas) => canvas.items[0]?.items[0]?.body.service[0]?.id.split('/').pop() ?? '',
);
const bookLabels = FIXTURES.manifestBook.items.map((canvas) => canvas.label.none[0] ?? '');

async function openWork(path: string, api?: FakePublicApi) {
  const user = userEvent.setup();
  const rendered = renderSite(path, api === undefined ? {} : { api });
  await screen.findByRole('heading', { level: 1 });
  // The deep-zoom engine loads lazily.
  await waitFor(() => {
    expect(viewers).toHaveLength(1);
  });
  const [viewer] = viewers;
  if (viewer === undefined) throw new Error('no viewer');
  return { ...rendered, user, viewer };
}

/** The text of the stage's toolbar (the page label, or the title for one image). */
const stageLabel = (label: string | RegExp) => screen.getByText(label, { selector: 'p' });

describe('the work page: a single image', () => {
  it('shows the record, rights, collections, IIIF and more from the collection', async () => {
    const { viewer, queryClient } = await openWork(`/works/${IMAGE.id}`);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.getByRole('heading', { level: 1, name: IMAGE.title })).toBeVisible();
    expect(
      screen.getByText(/Detroit Photographic Co\., photographer · 1900/, { selector: 'p' }),
    ).toBeVisible();

    // Names, genres, subjects and places link to filtered searches.
    expect(
      screen.getByRole('link', { name: 'Detroit Photographic Co. (photographer)' }),
    ).toHaveAttribute('href', '/search?f.name=Detroit+Photographic+Co.');
    expect(screen.getByRole('link', { name: 'Photochrom prints' })).toHaveAttribute(
      'href',
      '/search?f.genre=Photochrom+prints',
    );
    expect(screen.getByRole('link', { name: 'Mountains' })).toHaveAttribute(
      'href',
      '/search?f.subject=Mountains',
    );
    expect(screen.getByRole('link', { name: 'Boulder (Colo.)' })).toHaveAttribute(
      'href',
      '/search?f.place=Boulder+%28Colo.%29',
    );
    expect(screen.getByText('LOT 13923, no. 497')).toBeVisible();

    const rights = screen.getByRole('region', { name: 'Rights' });
    expect(within(rights).getByText('No Copyright - United States')).toBeVisible();
    expect(within(rights).getByText('No known restrictions on publication.')).toBeVisible();
    expect(within(rights).getByRole('link', { name: /rightsstatements\.org/ })).toHaveAttribute(
      'href',
      'https://rightsstatements.org/vocab/NoC-US/1.0/',
    );

    const partOf = screen.getByRole('region', { name: 'Part of' });
    expect(
      within(partOf).getByRole('link', { name: /Colorado in Photochrom, 1898-1905\s*12 works/ }),
    ).toHaveAttribute('href', '/collections/colorado-photochroms');

    const manifest = `${MANIFESTS}/${IMAGE.id}`;
    const iiif = screen.getByRole('region', { name: 'IIIF' });
    expect(within(iiif).getByText(manifest)).toBeVisible();
    expect(within(iiif).getByRole('link', { name: /Mirador/ })).toHaveAttribute(
      'href',
      `https://projectmirador.org/embed/?iiif-content=${encodeURIComponent(manifest)}`,
    );

    expect(
      screen.getByRole('heading', {
        level: 2,
        name: 'More from Colorado in Photochrom, 1898-1905',
      }),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'View collection' })).toHaveAttribute(
      'href',
      '/collections/colorado-photochroms',
    );

    // One image: no page turns, no page strip.
    expect(viewer.opened).toEqual([
      [
        {
          tileSource: `${IIIF}/${IMAGE.representativeFileSetId}/info.json`,
          x: 0,
          y: 0,
          height: 1,
        },
      ],
    ]);
    expect(viewer.options).toMatchObject({ keyboardNavEnabled: false, tabIndex: -1 });
    expect(screen.queryByRole('navigation', { name: 'Images' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Next/ })).toBeNull();
    expect(document.title).toBe(`${IMAGE.title} · Cloud Digital Library`);

    expect(await axeViolations()).toEqual([]);
  });

  it('zooms, fits, rotates and pans from the toolbar and the keyboard', async () => {
    const { user, viewer } = await openWork(`/works/${IMAGE.id}`);
    viewer.emit('open');
    expect(await screen.findByText('25%')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(viewer.viewport.zoomBy).toHaveBeenLastCalledWith(1.5);
    await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(viewer.viewport.zoomBy).toHaveBeenLastCalledWith(1 / 1.5);
    await user.click(screen.getByRole('button', { name: 'Fit to view' }));
    expect(viewer.viewport.goHome).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Rotate 90° clockwise' }));
    expect(viewer.viewport.setRotation).toHaveBeenLastCalledWith(90);
    viewer.emit('zoom', { zoom: 2 });
    expect(await screen.findByText('50%')).toBeVisible();

    const stage = screen.getByRole('application', { name: `Zoomable image: ${IMAGE.title}` });
    expect(stage).toHaveAccessibleDescription(/Plus and minus zoom/);
    await user.tab();
    stage.focus();
    await user.keyboard('+');
    expect(viewer.viewport.zoomBy).toHaveBeenLastCalledWith(1.5);
    await user.keyboard('-');
    expect(viewer.viewport.zoomBy).toHaveBeenLastCalledWith(1 / 1.5);
    await user.keyboard('0');
    expect(viewer.viewport.goHome).toHaveBeenCalledTimes(2);
    await user.keyboard('r');
    expect(viewer.viewport.setRotation).toHaveBeenLastCalledWith(180);
    // A single image has no pages to turn: the arrows pan.
    await user.keyboard('{ArrowRight}');
    expect(viewer.viewport.panBy).toHaveBeenLastCalledWith({ x: 0.1, y: 0 });
    await user.keyboard('{ArrowUp}');
    expect(viewer.viewport.panBy).toHaveBeenLastCalledWith({ x: 0, y: -0.1 });
  });

  it('says so when the image service cannot open the image', async () => {
    const { viewer } = await openWork(`/works/${IMAGE.id}`);
    viewer.emit('open-failed');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The image service could not open this image.',
    );
  });
});

describe('the work page: a book', () => {
  it('opens the page in ?page=, turns pages and keeps the address in step', async () => {
    const { user, viewer, router } = await openWork(`/works/${BOOK.id}?page=3`);
    // Phones and jsdom (no wide screen) start one page at a time.
    expect(stageLabel(`Page 3 of 6 · ${bookLabels[2] ?? ''}`)).toBeVisible();
    expect(viewer.opened.at(-1)).toEqual([
      { tileSource: `${IIIF}/${bookFileSets[2] ?? ''}/info.json`, x: 0, y: 0, height: 1 },
    ]);

    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(router.state.location.search).toBe('?page=4');
    expect(stageLabel(`Page 4 of 6 · ${bookLabels[3] ?? ''}`)).toBeVisible();

    // The page strip and the contents list mark the page and turn to another.
    const strip = screen.getByRole('navigation', { name: 'Pages' });
    expect(
      within(strip).getByRole('button', { name: `Page 4: ${bookLabels[3] ?? ''}` }),
    ).toHaveAttribute('aria-current', 'true');
    await user.click(within(strip).getByRole('button', { name: `Page 1: ${bookLabels[0] ?? ''}` }));
    expect(router.state.location.search).toBe('');
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();

    const contents = screen.getByRole('region', { name: 'Contents' });
    await user.click(
      within(contents).getByRole('button', { name: new RegExp(bookLabels[5] ?? '') }),
    );
    expect(router.state.location.search).toBe('?page=6');
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('shows facing pages in spread mode', async () => {
    const { user, viewer } = await openWork(`/works/${BOOK.id}?page=4`);
    const spread = screen.getByRole('button', { name: 'Spread' });
    expect(spread).toHaveAttribute('aria-pressed', 'false');
    await user.click(spread);
    expect(spread).toHaveAttribute('aria-pressed', 'true');
    expect(
      stageLabel(`Pages 4–5 of 6 · ${bookLabels[3] ?? ''}, ${bookLabels[4] ?? ''}`),
    ).toBeVisible();
    const [left, right] = FIXTURES.manifestBook.items.slice(3, 5);
    expect(viewer.opened.at(-1)).toEqual([
      { tileSource: `${IIIF}/${bookFileSets[3] ?? ''}/info.json`, x: 0, y: 0, height: 1 },
      {
        tileSource: `${IIIF}/${bookFileSets[4] ?? ''}/info.json`,
        x: (left?.width ?? 0) / (left?.height ?? 1) + 0.01,
        y: 0,
        height: 1,
      },
    ]);
    expect(right).toBeDefined();
    const contents = screen.getByRole('region', { name: 'Contents' });
    expect(
      within(contents)
        .getAllByRole('button')
        .filter((button) => button.getAttribute('aria-current') === 'true'),
    ).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(
      stageLabel(`Pages 2–3 of 6 · ${bookLabels[1] ?? ''}, ${bookLabels[2] ?? ''}`),
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Previous page' }));
    // The cover stands alone.
    expect(stageLabel(`Page 1 of 6 · ${bookLabels[0] ?? ''}`)).toBeVisible();
  });

  it('turns pages from the keyboard; the arrows pan once zoomed in', async () => {
    const { user, viewer, router } = await openWork(`/works/${BOOK.id}?page=2`);
    const stage = screen.getByRole('application', { name: `Zoomable image: ${BOOK.title}` });
    expect(stage).toHaveAccessibleDescription(/Page Up and Page Down turn the pages/);
    stage.focus();
    await user.keyboard('{PageDown}');
    expect(router.state.location.search).toBe('?page=3');
    await user.keyboard('{ArrowRight}');
    expect(router.state.location.search).toBe('?page=4');
    await user.keyboard('{ArrowLeft}');
    expect(router.state.location.search).toBe('?page=3');
    await user.keyboard('{PageUp}');
    expect(router.state.location.search).toBe('?page=2');
    await user.keyboard('{End}');
    expect(router.state.location.search).toBe('?page=6');
    await user.keyboard('{Home}');
    expect(router.state.location.search).toBe('');

    viewer.zoom = 2;
    await user.keyboard('{ArrowRight}');
    expect(router.state.location.search).toBe('');
    expect(viewer.viewport.panBy).toHaveBeenLastCalledWith({ x: 0.1, y: 0 });
  });

  it('passes axe with the reader, the strip and the contents', async () => {
    const { queryClient } = await openWork(`/works/${BOOK.id}?page=2`);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(await axeViolations()).toEqual([]);
  });
});

describe('the work page: video and audio', () => {
  const AV = FIXTURES.workAv;
  const [reel, recording] = FIXTURES.manifestAv.items;
  const streamOf = (canvas: typeof reel) => canvas?.items[0]?.items[0]?.body.id ?? '';

  async function openAv(path = `/works/${AV.id}`) {
    const user = userEvent.setup();
    const { router } = renderSite(path);
    await screen.findByRole('heading', { level: 1 });
    // The player (and hls.js) load lazily.
    await waitFor(() => {
      expect(players).toHaveLength(1);
    });
    return { user, router, player: players[0] };
  }

  it('plays a video through hls.js with its poster and caption track, without zoom tools', async () => {
    const { player } = await openAv();
    const video = screen.getByLabelText('Video: Commencement, 1962, Reel 1');
    expect(video.tagName).toBe('VIDEO');
    expect(player?.source).toBe(streamOf(reel));
    expect(player?.media).toBe(video);
    expect(video).toHaveAttribute('controls');
    expect(video).toHaveAttribute('crossorigin', 'anonymous');
    expect(video).toHaveAttribute(
      'poster',
      `${IIIF}/0199c5a4-7e1f-7c3a-9d2e-000000000011/full/!1600,1600/0/default.jpg`,
    );
    const track = video.querySelector('track');
    expect(track).toHaveAttribute('kind', 'captions');
    expect(track).toHaveAttribute('srclang', 'en');
    expect(track).toHaveAttribute('label', 'Captions (English)');
    expect(track).toHaveAttribute(
      'src',
      reel?.annotations?.[0]?.items[0]?.body.id ?? 'missing caption track',
    );
    expect(screen.queryByRole('application')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    expect(stageLabel('Item 1 of 2 · Reel 1')).toBeVisible();

    const strip = screen.getByRole('navigation', { name: 'Items' });
    expect(within(strip).getByRole('button', { name: /Item 1: Reel 1/ })).toHaveTextContent(
      '12:34',
    );
    expect(within(strip).getByRole('button', { name: /Item 2: 2/ })).toHaveTextContent('1:01');
    expect(viewers).toHaveLength(0);
  });

  it('turns to the audio, which plays without a poster', async () => {
    const { user, router, player } = await openAv();
    await user.click(screen.getByRole('button', { name: 'Next item' }));
    await waitFor(() => {
      expect(players).toHaveLength(2);
    });
    expect(player?.destroy).toHaveBeenCalled();
    expect(players[1]?.source).toBe(streamOf(recording));
    const audio = screen.getByLabelText('Audio: Commencement, 1962, 2');
    expect(audio).not.toHaveAttribute('poster');
    expect(audio.querySelector('track')).toBeNull();
    expect(router.state.location.search).toBe('?page=2');
  });

  it('lets Safari play the stream itself', async () => {
    const canPlay = vi
      .spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((type) => (type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''));
    try {
      renderSite(`/works/${AV.id}`);
      const video = await screen.findByLabelText('Video: Commencement, 1962, Reel 1');
      await waitFor(() => {
        expect(video).toHaveAttribute('src', streamOf(reel));
      });
      expect(players).toHaveLength(0);
    } finally {
      canPlay.mockRestore();
    }
  });

  it('says so when the stream cannot be played', async () => {
    const { player } = await openAv();
    act(() => {
      player?.emit('hlsError', { fatal: true, type: 'networkError' });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This recording could not be played.',
    );
  });

  it('says so when the browser has no Media Source Extensions', async () => {
    support.mse = false;
    renderSite(`/works/${AV.id}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This recording could not be played.',
    );
  });

  it('opens the player at ?t= on the canvas in ?page=, and drops it on turning', async () => {
    const { user, router, player } = await openAv(`/works/${AV.id}?t=15&page=2`);
    expect(player?.source).toBe(streamOf(recording));
    // hls.js starts loading there, and the element seeks once it knows the duration.
    expect(player?.config).toEqual({ startPosition: 15 });
    const audio = screen.getByLabelText<HTMLVideoElement>('Audio: Commencement, 1962, 2');
    act(() => {
      audio.dispatchEvent(new Event('loadedmetadata'));
    });
    expect(audio.currentTime).toBe(15);
    await user.click(screen.getByRole('button', { name: 'Previous item' }));
    await waitFor(() => {
      expect(players).toHaveLength(2);
    });
    expect(router.state.location.search).toBe('');
    expect(players[1]?.config).toEqual({});
  });

  it('seeks again when ?t= changes on the same stream', async () => {
    const { router } = await openAv(`/works/${AV.id}?t=15`);
    const video = screen.getByLabelText<HTMLVideoElement>('Video: Commencement, 1962, Reel 1');
    act(() => {
      video.dispatchEvent(new Event('loadedmetadata'));
    });
    expect(video.currentTime).toBe(15);
    const readyState = vi.spyOn(video, 'readyState', 'get').mockReturnValue(1);
    try {
      await act(async () => {
        await router.navigate(`/works/${AV.id}?t=90`);
      });
      expect(video.currentTime).toBe(90);
      // The same stream: nothing reloads.
      expect(players).toHaveLength(1);
    } finally {
      readyState.mockRestore();
    }
  });

  it('seeks a stream the browser plays itself at ?t=', async () => {
    const canPlay = vi
      .spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((type) => (type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''));
    try {
      renderSite(`/works/${AV.id}?t=42.5`);
      const video = await screen.findByLabelText<HTMLVideoElement>(
        'Video: Commencement, 1962, Reel 1',
      );
      await waitFor(() => {
        expect(video).toHaveAttribute('src', streamOf(reel));
      });
      act(() => {
        video.dispatchEvent(new Event('loadedmetadata'));
      });
      expect(video.currentTime).toBe(42.5);
    } finally {
      canPlay.mockRestore();
    }
  });

  it('offers the caption files for download, and passes axe', async () => {
    const { user } = await openAv();
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByText(/JPEG/)).toBeNull();
    expect(within(menu).getByText('Captions (Reel 1)')).toBeVisible();
    expect(
      within(menu).getByRole('menuitem', { name: /Captions \(English\)\s*WebVTT/ }),
    ).toHaveAttribute('href', reel?.annotations?.[0]?.items[0]?.body.id ?? '');
    await user.keyboard('{Escape}');
    expect(await axeViolations()).toEqual([]);
  });
});

describe('the work page actions', () => {
  it('offers the page on the stage in IIIF sizes, and the manifest', async () => {
    const { user } = await openWork(`/works/${BOOK.id}?page=2`);
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText(`This page (${bookLabels[1] ?? ''})`)).toBeVisible();
    const page = FIXTURES.manifestBook.items[1];
    const fileSet = bookFileSets[1] ?? '';
    expect(within(menu).getByRole('menuitem', { name: /Small JPEG\s*800 px/ })).toHaveAttribute(
      'href',
      `${IIIF}/${fileSet}/full/!800,800/0/default.jpg`,
    );
    expect(within(menu).getByRole('menuitem', { name: /Large JPEG\s*2,000 px/ })).toHaveAttribute(
      'href',
      `${IIIF}/${fileSet}/full/!2000,2000/0/default.jpg`,
    );
    const full = new RegExp(
      `Full size JPEG\\s*${(page?.width ?? 0).toLocaleString('en-US')} × ${(page?.height ?? 0).toLocaleString('en-US')}`,
    );
    expect(within(menu).getByRole('menuitem', { name: full })).toHaveAttribute(
      'href',
      `${IIIF}/${fileSet}/full/max/0/default.jpg`,
    );
    expect(within(menu).getByRole('menuitem', { name: 'IIIF manifest (JSON)' })).toHaveAttribute(
      'href',
      `${MANIFESTS}/${BOOK.id}`,
    );
  });

  it("offers a document's PDF for download", async () => {
    const pdf = 'https://api.example.org/media/aa/bb/cc/dd/x/BOOK-1.pdf';
    const api = new FakePublicApi().on('/iiif/manifests/:id', () =>
      Response.json({
        ...FIXTURES.manifestBook,
        rendering: [{ id: pdf, type: 'Text', label: { en: ['PDF'] }, format: 'application/pdf' }],
      }),
    );
    const { user } = await openWork(`/works/${BOOK.id}`, api);
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const menu = await screen.findByRole('menu');
    const item = within(menu).getByRole('menuitem', { name: 'PDF' });
    expect(item).toHaveAttribute('href', pdf);
    expect(item).toHaveAttribute('download');
  });

  it('shares a link to the work or to its page', async () => {
    const { user } = await openWork(`/works/${BOOK.id}?page=3`);
    await user.click(screen.getByRole('button', { name: 'Share' }));
    const dialog = await screen.findByRole('dialog', { name: 'Share this item' });
    const link = within(dialog).getByRole('textbox', { name: 'Link to this item' });
    const url = `${window.location.origin}/works/${BOOK.id}`;
    expect(link).toHaveValue(`${url}?page=3`);
    expect(within(dialog).getByRole('link', { name: 'Email' })).toHaveAttribute(
      'href',
      `mailto:?subject=${encodeURIComponent(BOOK.title)}&body=${encodeURIComponent(`${url}?page=3`)}`,
    );
    await user.click(within(dialog).getByRole('checkbox', { name: /Link to page 3/ }));
    expect(link).toHaveValue(url);
    await user.click(within(dialog).getByRole('button', { name: 'Copy link' }));
    expect(await navigator.clipboard.readText()).toBe(url);
    expect(await screen.findByText('Link copied')).toBeVisible();
    expect(await axeViolations()).toEqual([]);
  });

  it('cites the work in five formats', async () => {
    const { user } = await openWork(`/works/${BOOK.id}`);
    await user.click(screen.getByRole('button', { name: 'Cite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cite this item' });
    expect(within(dialog).getByRole('tab', { name: 'APA' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(dialog).getByRole('tabpanel')).toHaveTextContent(
      /^Cory, D\. \(1924\)\. Little Jack Rabbit's big blue book\. Grosset & Dunlap\. Cloud Digital Library\. http/,
    );
    expect(
      within(dialog).getByText(/^Accessed .+\. Rights: No Copyright - United States\.$/),
    ).toBeVisible();

    await user.click(within(dialog).getByRole('tab', { name: 'MLA' }));
    const mla = within(dialog).getByRole('tabpanel').textContent;
    expect(mla).toMatch(
      /^Cory, David\. Little Jack Rabbit's big blue book\. Grosset & Dunlap, 1924\./,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Copy citation' }));
    expect(await navigator.clipboard.readText()).toBe(mla);

    await user.click(within(dialog).getByRole('tab', { name: 'Chicago' }));
    expect(within(dialog).getByRole('tabpanel')).toHaveTextContent(
      /New York: Grosset & Dunlap, 1924\./,
    );
    await user.click(within(dialog).getByRole('tab', { name: 'BibTeX' }));
    expect(within(dialog).getByRole('tabpanel')).toHaveTextContent(/^@book\{cory1924little,/);
    expect(within(dialog).getByRole('button', { name: 'Download RIS' })).toBeVisible();
    expect(await axeViolations()).toEqual([]);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('opens the manifest in other IIIF viewers', async () => {
    const { user } = await openWork(`/works/${IMAGE.id}`);
    const manifest = `${MANIFESTS}/${IMAGE.id}`;
    await user.click(screen.getByRole('button', { name: 'IIIF' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Open in Theseus' })).toHaveAttribute(
      'href',
      `https://theseusviewer.org/?iiif-content=${encodeURIComponent(manifest)}`,
    );
    expect(within(menu).getByRole('menuitem', { name: 'What is IIIF?' })).toHaveAttribute(
      'href',
      'https://iiif.io/get-started/',
    );
    await user.click(within(menu).getByRole('menuitem', { name: 'Copy manifest URL' }));
    expect(await navigator.clipboard.readText()).toBe(manifest);
  });
});

describe('the work page states', () => {
  it('shows "not found" for an unknown work', async () => {
    renderSite('/works/0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
  });

  it('shows "not found" when only the manifest is missing', async () => {
    const api = new FakePublicApi().on('/iiif/manifests/:id', () => notFound());
    renderSite(`/works/${IMAGE.id}`, { api });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'We’re not in Kansas anymore' }),
    ).toBeVisible();
  });

  it('waits while the library wakes up', async () => {
    const api = new FakePublicApi().on('/iiif/manifests/:id', () => resuming());
    renderSite(`/works/${IMAGE.id}`, { api });
    expect(
      await screen.findByRole('heading', { level: 2, name: 'The library is waking up' }),
    ).toBeVisible();
  });
});

describe('pages and spreads', () => {
  it('pairs facing pages after the cover', () => {
    expect([0, 1, 2, 3, 4, 5].map((index) => spreadOf(index, 6))).toEqual([
      [0],
      [1, 2],
      [1, 2],
      [3, 4],
      [3, 4],
      [5],
    ]);
    expect(spreadOf(0, 1)).toEqual([0]);
    expect(turnTo(0, 6, 'spread', 1)).toBe(1);
    expect(turnTo(2, 6, 'spread', 1)).toBe(3);
    expect(turnTo(3, 6, 'spread', -1)).toBe(1);
    expect(turnTo(5, 6, 'spread', 1)).toBeUndefined();
    expect(turnTo(0, 6, 'page', -1)).toBeUndefined();
  });

  it('reads ?t= as non-negative seconds', () => {
    expect(startFromParam('15')).toBe(15);
    expect(startFromParam('7.25')).toBe(7.25);
    expect(startFromParam('0')).toBe(0);
    expect(startFromParam('-3')).toBeUndefined();
    expect(startFromParam('soon')).toBeUndefined();
    expect(startFromParam('')).toBeUndefined();
    expect(startFromParam(null)).toBeUndefined();
  });

  it('reads ?page= leniently', () => {
    expect(pageFromParam('3', 6)).toBe(2);
    expect(pageFromParam('99', 6)).toBe(5);
    expect(pageFromParam('0', 6)).toBe(0);
    expect(pageFromParam('two', 6)).toBe(0);
    expect(pageFromParam(null, 6)).toBe(0);
  });
});
