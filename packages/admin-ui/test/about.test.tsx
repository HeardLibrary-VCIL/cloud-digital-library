import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FakeAdminApi, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

/** Slice U3: the About tab's sections, section index, save bar and term pickers. */

function apiWithOz() {
  const api = new FakeAdminApi();
  api.addWork(
    work({
      id: IDS.w1,
      accessionNumber: 'RBK-0001',
      title: 'The wonderful Wizard of Oz',
      mods: {
        titleInfo: [{ nonSort: 'The', title: 'wonderful Wizard of Oz' }],
        name: [{ type: 'personal', namePart: 'Baum, L. Frank', role: ['aut'] }],
        originInfo: { dateIssued: '1900', publisher: ['Geo. M. Hill Co.'] },
      },
    }),
  );
  return api;
}

const section = (name: RegExp) => screen.getByRole('button', { name });
const subjects = () => document.getElementById('section-subject') ?? document.body;

describe('work editor: About sections', () => {
  it('opens sections with content, counts items and opens closed ones from the index', async () => {
    renderApp(`/works/${IDS.w1}`, apiWithOz());
    await screen.findByLabelText('Title (required)');
    expect(section(/^Titles 1$/)).toHaveAttribute('aria-expanded', 'true');
    expect(section(/^Names 1$/)).toHaveAttribute('aria-expanded', 'true');
    expect(section(/^Subjects$/)).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(section(/^Titles/));
    expect(screen.queryByLabelText('Title (required)')).toBeNull();

    const index = screen.getByRole('navigation', { name: 'On this page' });
    await userEvent.click(within(index).getByRole('link', { name: 'Subjects' }));
    expect(section(/^Subjects$/)).toHaveAttribute('aria-expanded', 'true');
    expect(within(subjects()).getByText('None')).toBeInTheDocument();
  });

  it('adds an item from the section header, opening the section', async () => {
    renderApp(`/works/${IDS.w1}`, apiWithOz());
    await screen.findByLabelText('Title (required)');
    await userEvent.click(screen.getByRole('button', { name: 'Add subject' }));
    expect(section(/^Subjects 1$/)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('combobox', { name: 'Subject kind (required)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Subject 1' })).toBeInTheDocument();
  });

  it('says what is unsaved, and on a failed save opens and focuses the field to fix', async () => {
    const api = apiWithOz();
    const { container } = renderApp(`/works/${IDS.w1}`, api);
    await screen.findByLabelText('Title (required)');
    expect(screen.getByText('No unsaved changes')).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Date issued'), 'X');
    expect(screen.getByText('1 unsaved change · saves as version 2')).toBeInTheDocument();
    await userEvent.click(section(/^Origin/));
    expect(screen.queryByLabelText('Date issued')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const date = await screen.findByLabelText('Date issued');
    await waitFor(() => {
      expect(date).toHaveFocus();
    });
    expect(date).toBeInvalid();
    expect(section(/^Origin 1 to fix$/)).toHaveAttribute('aria-expanded', 'true');
    const index = screen.getByRole('navigation', { name: 'On this page' });
    expect(within(index).getByRole('link', { name: 'Origin 1 to fix' })).toBeInTheDocument();
    expect(
      screen.getByText('1 unsaved change · Fix the 1 highlighted field before saving.'),
    ).toBeInTheDocument();
    expect(api.requestsTo('PATCH', `/works/${IDS.w1}`)).toHaveLength(0);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('picks relator roles as chips and saves their codes', async () => {
    const api = apiWithOz();
    renderApp(`/works/${IDS.w1}`, api);
    expect(await screen.findByText('Author (aut)')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('combobox', { name: 'Roles' }), 'Pho');
    await userEvent.click(await screen.findByRole('option', { name: 'Photographer (pht)' }));
    expect(screen.getByRole('button', { name: 'Remove Photographer (pht)' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved version 2.');
    const patch = api.requestsTo('PATCH', `/works/${IDS.w1}`)[0];
    expect(patch?.body).toMatchObject({
      mods: { name: [{ namePart: 'Baum, L. Frank', role: ['aut', 'pht'] }] },
    });
  });

  it('picks a rights statement from the grouped terms', async () => {
    const api = apiWithOz();
    renderApp(`/works/${IDS.w1}`, api);
    await screen.findByLabelText('Title (required)');
    await userEvent.click(screen.getByRole('button', { name: 'Add access condition' }));
    await userEvent.click(
      screen.getByRole('combobox', { name: 'Access condition type (required)' }),
    );
    await userEvent.click(await screen.findByRole('option', { name: 'use and reproduction' }));
    await userEvent.type(screen.getByRole('combobox', { name: 'Rights URI' }), 'No Copy');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('Rights statements')).toBeInTheDocument();
    await userEvent.click(
      // The fake API answers both vocabularies with the same term; take the rights statement.
      within(listbox).getAllByRole('option', { name: /No Copyright/ })[0] ?? listbox,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    // Toasts outlive a test (sonner's store is global), so the last test's may still show.
    await screen.findAllByText('Saved version 2.');
    expect(api.requestsTo('PATCH', `/works/${IDS.w1}`)[0]?.body).toMatchObject({
      mods: {
        accessCondition: [
          {
            type: 'use and reproduction',
            uri: 'http://rightsstatements.org/vocab/NoC-US/1.0/',
          },
        ],
      },
    });
  });

  it('shows the work header with its facts and the tabs', async () => {
    renderApp(`/works/${IDS.w1}`, apiWithOz());
    expect(
      await screen.findByRole('heading', { level: 1, name: 'The wonderful Wizard of Oz' }),
    ).toBeInTheDocument();
    expect(screen.getByText('RBK-0001', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('Not published')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
  });
});
