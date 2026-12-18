import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { collection, FakeAdminApi, fileSet, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

vi.mock('openseadragon', () => ({
  default: vi.fn(() => ({
    addHandler: vi.fn(),
    destroy: vi.fn(),
    viewport: { zoomBy: vi.fn(), applyConstraints: vi.fn(), goHome: vi.fn() },
  })),
}));

function apiWithWork() {
  const api = new FakeAdminApi();
  api.addWork(
    work({
      id: IDS.w1,
      accessionNumber: 'COU-PH-0001',
      title: 'Flatirons from Chautauqua',
      mods: {
        titleInfo: [{ title: 'Flatirons from Chautauqua' }],
        subject: [{ kind: 'topic', value: 'Mountains' }],
      },
    }),
  );
  return api;
}

describe('works list', () => {
  it('lists works, searches on the server and links to the editor', async () => {
    const api = apiWithWork();
    api.addWork(work({ id: IDS.w2, accessionNumber: 'MS-0002', title: 'Diary' }));
    const { container } = renderApp('/works', api);
    expect(await screen.findByRole('link', { name: 'Flatirons from Chautauqua' })).toHaveAttribute(
      'href',
      `/works/${IDS.w1}`,
    );
    expect(screen.getByRole('link', { name: 'Diary' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Create work' })).toBeInTheDocument();

    await userEvent.type(screen.getByRole('searchbox', { name: 'Search works' }), 'diary');
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Flatirons from Chautauqua' })).toBeNull();
    });
    // The search ran on the server (a late refetch of the unfiltered first page may follow it).
    expect(api.requestsTo('GET', '/works').map((r) => r.query.get('q'))).toContain('diary');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('hides create for viewers', async () => {
    renderApp('/works', apiWithWork().as('viewer'));
    await screen.findByRole('link', { name: 'Flatirons from Chautauqua' });
    expect(screen.queryByRole('link', { name: 'Create work' })).toBeNull();
  });
});

describe('create work', () => {
  it('requires accession number and title, then creates and opens the work', async () => {
    const api = new FakeAdminApi();
    const { router } = renderApp('/works/new', api);
    await userEvent.click(await screen.findByRole('button', { name: 'Create work' }));
    expect(screen.getByText('Enter the accession number.')).toBeInTheDocument();
    expect(api.requestsTo('POST', '/works')).toHaveLength(0);

    await userEvent.type(screen.getByLabelText(/^Accession number/), 'COU-NEW-1');
    await userEvent.type(screen.getByLabelText(/^Title/), 'A new work');
    await userEvent.click(screen.getByRole('button', { name: 'Create work' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/works/${IDS.w2}`);
    });
    expect(api.requestsTo('POST', '/works')[0]?.body).toEqual({
      accessionNumber: 'COU-NEW-1',
      mods: { titleInfo: [{ title: 'A new work' }] },
      workType: 'image',
      visibility: 'private',
    });
  });
});

describe('work editor: About', () => {
  it('renders the profile, saves only what changed with If-Match', async () => {
    const api = apiWithWork();
    const { container } = renderApp(`/works/${IDS.w1}`, api);
    const title = await screen.findByLabelText('Title (required)');
    expect(title).toHaveValue('Flatirons from Chautauqua');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    await userEvent.clear(title);
    await userEvent.type(title, 'Flatirons at dawn');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved version 2.');
    const patch = api.requestsTo('PATCH', `/works/${IDS.w1}`)[0];
    expect(patch?.headers.get('if-match')).toBe('"1"');
    expect(patch?.body).toEqual({
      mods: {
        titleInfo: [{ title: 'Flatirons at dawn' }],
        subject: [{ kind: 'topic', value: 'Mountains' }],
      },
    });
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('switch', { name: /Publish/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved version 3.');
    const publish = api.requestsTo('PATCH', `/works/${IDS.w1}`)[1];
    expect(publish?.headers.get('if-match')).toBe('"2"');
    expect(publish?.body).toEqual({ published: true });
  });

  it('shows profile errors before sending anything', async () => {
    const api = apiWithWork();
    renderApp(`/works/${IDS.w1}`, api);
    const title = await screen.findByLabelText('Title (required)');
    await userEvent.clear(title);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByText(/Fix the 1 highlighted field/)).length).toBeGreaterThan(0);
    expect(api.requestsTo('PATCH', `/works/${IDS.w1}`)).toHaveLength(0);
  });

  it('maps the API validation errors to their fields', async () => {
    const api = apiWithWork();
    api.overrides.set(`PATCH /works/${IDS.w1}`, () =>
      Response.json(
        {
          type: 'urn:cdl:problem:validation',
          title: 'invalid',
          status: 400,
          errors: [{ in: 'body', pointer: '/mods/titleInfo/0/title', message: 'Server says no' }],
        },
        { status: 400, headers: { 'content-type': 'application/problem+json' } },
      ),
    );
    renderApp(`/works/${IDS.w1}`, api);
    await userEvent.type(await screen.findByLabelText('Title (required)'), '!');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Server says no')).toBeInTheDocument();
  });

  it('explains a stale version (412) and reloads on request', async () => {
    const api = apiWithWork();
    renderApp(`/works/${IDS.w1}`, api);
    const title = await screen.findByLabelText('Title (required)');
    // Someone else saves version 2 meanwhile.
    const current = api.works.get(IDS.w1);
    if (current) api.works.set(IDS.w1, { ...current, version: 2, accessionNumber: 'COU-PH-0001b' });
    await userEvent.type(title, '!');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This work changed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(await screen.findByDisplayValue('COU-PH-0001b')).toBeInTheDocument();
  });

  it('is read-only for viewers', async () => {
    renderApp(`/works/${IDS.w1}`, apiWithWork().as('viewer'));
    expect(await screen.findByLabelText('Title (required)')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.getByText(/editing needs the editor role/)).toBeInTheDocument();
  });

  it('adds and removes repeatable elements', async () => {
    renderApp(`/works/${IDS.w1}`, apiWithWork());
    await screen.findByLabelText('Title (required)');
    await userEvent.click(screen.getByRole('button', { name: 'Remove Subject 1' }));
    expect(screen.queryByRole('button', { name: 'Remove Subject 1' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add subject' }));
    expect(screen.getByRole('button', { name: 'Remove Subject 1' })).toBeInTheDocument();
  });
});

describe('work editor: Structure', () => {
  it('reorders access files and saves the order with the work ETag', async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [
      fileSet({ id: IDS.f1, rank: 1, label: 'Front' }),
      fileSet({ id: IDS.f2, rank: 2, label: 'Back', hasImage: false }),
      fileSet({ id: IDS.f3, role: 'P', rank: 1, label: 'Master' }),
    ]);
    const { container } = renderApp(`/works/${IDS.w1}?tab=structure`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Move Back up' }));
    const list = screen.getByRole('list', { name: 'Access files in order' });
    const [firstRow] = within(list).getAllByRole('listitem');
    if (firstRow === undefined) throw new Error('no rows');
    expect(within(firstRow).getByText('Back')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Thumbnail of Front' })).toHaveAttribute(
      'src',
      `/iiif/3/${IDS.f1}/full/!80,80/0/default.jpg`,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save order' }));
    await screen.findByText('Saved the new order.');
    const put = api.requestsTo('PUT', `/works/${IDS.w1}/file-sets/order`)[0];
    expect(put?.headers.get('if-match')).toBe('"1"');
    expect(put?.body).toEqual({ role: 'A', fileSetIds: [IDS.f2, IDS.f1] });
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: /^Preservation/ }));
    expect(await screen.findByText('Master')).toBeInTheDocument();
  });
});

describe('work editor: Viewer', () => {
  it('opens the first image of the work in the deep-zoom viewer', async () => {
    const api = apiWithWork();
    api.fileSets.set(IDS.w1, [
      fileSet({ id: IDS.f2, rank: 1, label: 'No image', hasImage: false }),
      fileSet({ id: IDS.f1, rank: 2, label: 'Front' }),
    ]);
    const OpenSeadragon = (await import('openseadragon')).default as unknown as ReturnType<
      typeof vi.fn
    >;
    renderApp(`/works/${IDS.w1}?tab=viewer`, api);
    expect(await screen.findByRole('img', { name: 'Zoomable image: Front' })).toBeInTheDocument();
    expect(OpenSeadragon).toHaveBeenCalledWith(
      expect.objectContaining({ tileSources: `/iiif/3/${IDS.f1}/info.json` }),
    );
  });
});

describe('work editor: Collections', () => {
  it('adds the work to a collection', async () => {
    const api = apiWithWork();
    api.addCollection(collection({ id: IDS.c1, title: 'Chautauqua photographs' }));
    renderApp(`/works/${IDS.w1}?tab=collections`, api);
    expect(await screen.findByText('Not in any collection')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('combobox', { name: 'Add to collection' }));
    await userEvent.click(await screen.findByText('Chautauqua photographs'));
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('link', { name: 'Chautauqua photographs' })).toBeInTheDocument();
    expect(api.requestsTo('PUT', `/collections/${IDS.c1}/works/${IDS.w1}`)).toHaveLength(1);
  });
});

describe('work delete', () => {
  it('lets admins delete after confirming', async () => {
    const api = apiWithWork().as('admin');
    const { router } = renderApp(`/works/${IDS.w1}`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/works');
    });
    expect(api.requestsTo('DELETE', `/works/${IDS.w1}`)[0]?.headers.get('if-match')).toBe('"1"');
    // The deleted work is not fetched again (that would only answer 404).
    const deleteAt = api.requests.findIndex((r) => r.method === 'DELETE');
    expect(api.requests.slice(deleteAt + 1).filter((r) => r.path === `/works/${IDS.w1}`)).toEqual(
      [],
    );
  });
});

describe('collections', () => {
  it('creates a collection with a slug derived from the title', async () => {
    const api = new FakeAdminApi();
    const { router, container } = renderApp('/collections/new', api);
    await userEvent.type(
      await screen.findByRole('textbox', { name: 'Title' }),
      'Chautauqua Photographs, 1898',
    );
    expect(screen.getByLabelText(/^Slug/)).toHaveValue('chautauqua-photographs-1898');
    expect(await axeViolations(container)).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Create collection' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/collections/${IDS.c1}`);
    });
    expect(api.requestsTo('POST', '/collections')[0]?.body).toMatchObject({
      slug: 'chautauqua-photographs-1898',
      title: 'Chautauqua Photographs, 1898',
    });
  });

  it('edits a collection and lists its works', async () => {
    const api = apiWithWork();
    api.addCollection(collection({ id: IDS.c1, title: 'Old title' }));
    api.memberships.set(IDS.c1, new Set([IDS.w1]));
    const { container } = renderApp(`/collections/${IDS.c1}`, api);
    expect(
      await screen.findByRole('link', { name: 'Flatirons from Chautauqua' }),
    ).toBeInTheDocument();
    const title = screen.getByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'New title');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved the collection.');
    expect(api.requestsTo('PATCH', `/collections/${IDS.c1}`)[0]?.body).toEqual({
      title: 'New title',
    });
    expect(
      api.requestsTo('GET', '/works').some((r) => r.query.get('f.collection') === IDS.c1),
    ).toBe(true);
    expect(await axeViolations(container)).toEqual([]);
  });
});
