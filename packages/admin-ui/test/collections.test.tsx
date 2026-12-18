import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { collection, FakeAdminApi, fileSet, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

const C2 = '01990000-0000-7000-8000-0000000000c2';

function problem(status: number, kind: string) {
  return () =>
    Response.json(
      { type: `urn:cdl:problem:${kind}`, title: kind, status, detail: kind },
      { status, headers: { 'content-type': 'application/problem+json' } },
    );
}

/** Two works (one with an image) and two collections, the first with both works. */
function catalogue() {
  const api = new FakeAdminApi();
  api.addWork(work({ id: IDS.w1, accessionNumber: 'PHC-0003', title: "Long's Peak" }));
  api.addWork(work({ id: IDS.w2, accessionNumber: 'PHC-0001', title: 'Boulder, Colorado' }));
  api.fileSets.set(IDS.w1, [fileSet({ id: IDS.f1, role: 'A', hasImage: true })]);
  api.addCollection(
    collection({
      id: IDS.c1,
      title: 'Peaks of the West',
      slug: 'peaks-of-the-west',
      description: 'Mountain views from the other collections.',
      visibility: 'private',
      published: false,
    }),
  );
  api.addCollection(
    collection({ id: C2, title: 'Colorado in Photochrom', slug: 'photochroms', featured: true }),
  );
  api.memberships.set(IDS.c1, new Set([IDS.w1]));
  return api;
}

describe('collections list', () => {
  it('shows a card per collection with its image, state and size', async () => {
    const { container } = renderApp('/collections', catalogue());
    const peaks = (await screen.findByRole('link', { name: 'Peaks of the West' })).closest('li');
    expect(peaks).not.toBeNull();
    const card = within(peaks as HTMLElement);
    expect(card.getByText('Mountain views from the other collections.')).toBeInTheDocument();
    expect(card.getByText('Private')).toBeInTheDocument();
    expect(card.getByText('Not published')).toBeInTheDocument();
    expect(card.getByText(/1 work ·/)).toBeInTheDocument();
    expect(card.getByText('/peaks-of-the-west')).toBeInTheDocument();
    expect(peaks?.querySelector('img')?.getAttribute('src')).toContain(IDS.f1);

    const photochroms = within(
      screen.getByRole('link', { name: 'Colorado in Photochrom' }).closest('li') as HTMLElement,
    );
    expect(photochroms.getByText('Published')).toBeInTheDocument();
    expect(photochroms.getByText('Featured')).toBeInTheDocument();
    expect(photochroms.getByText(/0 works ·/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Create collection' })).toHaveAttribute(
      'href',
      '/collections/new',
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it('shows a placeholder and no works for an empty collection', async () => {
    const api = catalogue();
    api.overrides.set('GET /collections', () =>
      Response.json({
        items: [...api.collections.values()].map((c) => ({
          ...c,
          workCount: 0,
          thumbnailFileSetIds: [],
        })),
        nextCursor: null,
      }),
    );
    renderApp('/collections', api);
    const peaks = (await screen.findByRole('link', { name: 'Peaks of the West' })).closest('li');
    expect(peaks?.querySelector('img')).toBeNull();
    expect(within(peaks as HTMLElement).getByText(/0 works ·/)).toBeInTheDocument();
    expect(within(peaks as HTMLElement).getByText('/peaks-of-the-west')).toBeInTheDocument();
  });

  it('says when there are none, and hides create from viewers', async () => {
    const { container } = renderApp('/collections', new FakeAdminApi().as('viewer'));
    expect(await screen.findByText('No collections yet')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create collection' })).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('shows a failed load with Retry', async () => {
    const api = catalogue();
    api.overrides.set('GET /collections', problem(500, 'internal'));
    renderApp('/collections', api);
    expect(await screen.findByText('The collections could not be loaded')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Peaks of the West' })).toBeInTheDocument();
  });
});

describe('create collection', () => {
  it('requires a title and a valid slug before sending', async () => {
    const api = new FakeAdminApi();
    renderApp('/collections/new', api);
    await userEvent.click(await screen.findByRole('button', { name: 'Create collection' }));
    expect(screen.getByText('Enter the title.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveAttribute('aria-invalid', 'true');
    expect(api.requestsTo('POST', '/collections')).toHaveLength(0);
  });

  it('shows a taken slug on the slug field', async () => {
    const api = new FakeAdminApi();
    api.overrides.set('POST /collections', problem(409, 'conflict'));
    renderApp('/collections/new', api);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Title' }), 'Peaks');
    await userEvent.click(screen.getByRole('button', { name: 'Create collection' }));
    expect(
      await screen.findByText('Another collection already uses this slug.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^Slug/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('keeps an edited slug when the title changes, and sends the flags', async () => {
    const api = new FakeAdminApi();
    renderApp('/collections/new', api);
    const slug = await screen.findByLabelText(/^Slug/);
    await userEvent.type(slug, 'my-slug');
    await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), 'Peaks');
    expect(slug).toHaveValue('my-slug');
    await userEvent.click(screen.getByRole('switch', { name: 'Featured' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create collection' }));
    await waitFor(() => {
      expect(api.requestsTo('POST', '/collections')[0]?.body).toEqual({
        slug: 'my-slug',
        title: 'Peaks',
        visibility: 'private',
        published: false,
        featured: true,
      });
    });
  });
});

describe('collection page', () => {
  it('lists the unsaved changes, warns about publishing a private collection and discards', async () => {
    const { container } = renderApp(`/collections/${IDS.c1}`, catalogue());
    expect(
      await screen.findByRole('heading', { name: 'Peaks of the West', level: 1 }),
    ).toBeVisible();
    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    await userEvent.click(screen.getByRole('switch', { name: 'Published' }));
    expect(screen.getByText('1 unsaved change: Published')).toBeInTheDocument();
    expect(screen.getByText('Publishing a private collection')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByRole('switch', { name: 'Published' })).not.toBeChecked();
    expect(screen.queryByText('Publishing a private collection')).toBeNull();
  });

  it('saves only what changed, with If-Match', async () => {
    const api = catalogue();
    renderApp(`/collections/${IDS.c1}`, api);
    await userEvent.click(await screen.findByRole('switch', { name: 'Published' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved the collection.');
    const [patch] = api.requestsTo('PATCH', `/collections/${IDS.c1}`);
    expect(patch?.body).toEqual({ published: true });
    expect(patch?.headers.get('if-match')).toBe('"1"');
    expect(await screen.findByText('All changes saved')).toBeInTheDocument();
  });

  it('offers Reload when someone else saved first', async () => {
    const api = catalogue();
    api.overrides.set(`PATCH /collections/${IDS.c1}`, problem(412, 'precondition-failed'));
    renderApp(`/collections/${IDS.c1}`, api);
    await userEvent.click(await screen.findByRole('switch', { name: 'Featured' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This collection changed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(screen.queryByText('This collection changed')).toBeNull();
    });
  });

  it('is read-only for viewers', async () => {
    const { container } = renderApp(`/collections/${IDS.c1}`, catalogue().as('viewer'));
    expect(await screen.findByRole('link', { name: "Long's Peak" })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveAttribute('readonly');
    expect(screen.getByRole('switch', { name: 'Published' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Add a work' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('deletes after confirmation (admins)', async () => {
    const api = catalogue().as('admin');
    api.overrides.set(`DELETE /collections/${IDS.c1}`, () => new Response(null, { status: 204 }));
    const { router } = renderApp(`/collections/${IDS.c1}`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete collection' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/collections');
    });
    expect(api.requestsTo('DELETE', `/collections/${IDS.c1}`)[0]?.headers.get('if-match')).toBe(
      '"1"',
    );
  });
});

describe('collection members', () => {
  it('searches as you type, adds the chosen work and removes one', async () => {
    const api = catalogue();
    const { container } = renderApp(`/collections/${IDS.c1}`, api);
    const table = await screen.findByRole('table', { name: 'Works in this collection' });
    expect(await within(table).findByRole('link', { name: "Long's Peak" })).toBeInTheDocument();
    // In the page header and the section heading.
    expect(screen.getAllByText('1 work')).toHaveLength(2);

    const picker = screen.getByRole('combobox', { name: 'Add a work' });
    await userEvent.type(picker, 'boulder');
    const option = await screen.findByRole('option', { name: /Boulder, Colorado/ });
    expect(api.requestsTo('GET', '/works').map((r) => r.query.get('q'))).toContain('boulder');
    // Members already in the collection are not offered.
    expect(screen.queryByRole('option', { name: /Long's Peak/ })).toBeNull();
    await userEvent.click(option);
    await screen.findByText('Added PHC-0001.');
    expect(api.requestsTo('PUT', `/collections/${IDS.c1}/works/${IDS.w2}`)).toHaveLength(1);
    expect(await within(table).findByRole('link', { name: 'Boulder, Colorado' })).toBeVisible();
    // The picker is empty again and keeps the focus, for the next work.
    const next = screen.getByRole('combobox', { name: 'Add a work' });
    expect(next).toHaveValue('');
    await waitFor(() => {
      expect(next).toHaveFocus();
    });
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: "Remove Long's Peak" }));
    await screen.findByText('Removed PHC-0003.');
    expect(api.requestsTo('DELETE', `/collections/${IDS.c1}/works/${IDS.w1}`)).toHaveLength(1);
    await waitFor(() => {
      expect(within(table).queryByRole('link', { name: "Long's Peak" })).toBeNull();
    });
  });

  it('says when nothing matches and when a collection has no works', async () => {
    const api = catalogue();
    renderApp(`/collections/${C2}`, api);
    expect(await screen.findByText('No works yet')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('combobox', { name: 'Add a work' }), 'zzz');
    expect(await screen.findByText('No matching works.')).toBeInTheDocument();
  });

  it('shows a failed add', async () => {
    const api = catalogue();
    api.overrides.set(`PUT /collections/${IDS.c1}/works/${IDS.w2}`, problem(500, 'internal'));
    renderApp(`/collections/${IDS.c1}`, api);
    await userEvent.type(await screen.findByRole('combobox', { name: 'Add a work' }), 'boulder');
    await userEvent.click(await screen.findByRole('option', { name: /Boulder, Colorado/ }));
    expect(await screen.findByText('The work could not be added')).toBeInTheDocument();
  });
});
