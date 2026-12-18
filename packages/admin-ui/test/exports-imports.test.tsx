import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ImportRow } from '../src/api/client.js';
import { collection, exportJob, FakeAdminApi, IDS, importJob } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

/** Slice U7: the exports and imports screens on the Reading Room kit. */

const staleRow = (row: number, workId: string, accessionNumber: string): ImportRow => ({
  row,
  status: 'invalid',
  workId,
  accessionNumber,
  expectedVersion: 3,
  newVersion: null,
  errors: [
    {
      code: 'version-stale',
      message: 'the work was changed after this sheet was exported',
      row,
      column: 'version',
    },
  ],
});

describe('exports page states', () => {
  it('shows a running export with its progress and a failed one with its reason', async () => {
    const api = new FakeAdminApi();
    api.exports.set(
      IDS.e1,
      exportJob({ id: IDS.e1, status: 'running', workCount: 21, processedCount: 14 }),
    );
    api.exports.set(
      '01990000-0000-7000-8000-0000000000e9',
      exportJob({
        id: '01990000-0000-7000-8000-0000000000e9',
        status: 'failed',
        format: 'mods',
        error: 'The export ran out of time; split it into smaller parts.',
      }),
    );
    const { container } = renderApp('/exports', api);
    expect(await screen.findByText('Exporting 14 of 21')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Export progress' })).toHaveAttribute(
      'aria-valuenow',
      String((14 / 21) * 100),
    );
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(
      screen.getByText('The export ran out of time; split it into smaller parts.'),
    ).toBeInTheDocument();
    expect(screen.getByText('MODS zip')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('names the format choices as a radio group and exports a collection', async () => {
    const api = new FakeAdminApi();
    api.addCollection(collection({ id: IDS.c1 }));
    renderApp('/exports', api);
    expect(await screen.findByText('No exports yet')).toBeInTheDocument();
    const formats = screen.getByRole('radiogroup', { name: 'Format' });
    expect(within(formats).getByRole('radio', { name: 'CSV sheet' })).toBeChecked();
    expect(
      within(formats).getByRole('radio', { name: 'MODS XML (zip)' }),
    ).toHaveAccessibleDescription('One MODS 3.8 document per work, named by accession number.');

    await userEvent.click(screen.getByRole('combobox', { name: 'Collection (optional)' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Chautauqua photographs' }));
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    await screen.findByText(/Export started/);
    expect(api.requestsTo('POST', '/exports')[0]?.body).toEqual({
      format: 'csv',
      selection: { collectionId: IDS.c1 },
    });
  });
});

describe('imports page', () => {
  it('takes a dropped sheet, refuses other files and lets the sheet be removed', async () => {
    renderApp('/imports', new FakeAdminApi());
    await screen.findByText('No imports yet');
    const zone = screen.getByText('Drop the edited CSV here').parentElement;
    if (zone === null) throw new Error('the drop zone is missing');
    const image = new File(['x'], 'scan.tif', { type: 'image/tiff' });
    fireEvent.drop(zone, { dataTransfer: { files: [image], types: ['Files'] } });
    expect(screen.getByRole('alert')).toHaveTextContent('scan.tif is not a .csv file.');
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();

    const sheet = new File(['id,version\r\n'], 'edits.csv', { type: 'text/csv' });
    fireEvent.drop(zone, { dataTransfer: { files: [sheet], types: ['Files'] } });
    expect(screen.getByText('edits.csv')).toBeInTheDocument();
    expect(screen.getByLabelText('Label (optional)')).toHaveAttribute('placeholder', 'edits.csv');
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Remove sheet' }));
    expect(screen.queryByText('edits.csv')).toBeNull();
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
  });

  it('lists imports with links to their pages', async () => {
    const api = new FakeAdminApi().as('viewer');
    api.imports.set(
      IDS.i1,
      importJob({ id: IDS.i1, status: 'completed', rowCount: 7, updatedCount: 7 }),
    );
    const { container } = renderApp('/imports', api);
    expect(await screen.findByRole('link', { name: 'edits.csv' })).toHaveAttribute(
      'href',
      `/imports/${IDS.i1}`,
    );
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose sheet' })).toBeNull();
    expect(screen.queryByLabelText('Choose sheet')).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('import page', () => {
  it('filters rows by status with counts', async () => {
    const api = new FakeAdminApi();
    api.imports.set(
      IDS.i1,
      importJob({
        id: IDS.i1,
        status: 'completed',
        rowCount: 3,
        updatedCount: 2,
        unchangedCount: 1,
      }),
    );
    api.importRows.set(IDS.i1, [
      { ...staleRow(2, IDS.w1, 'COU-PH-0001'), status: 'updated', newVersion: 4, errors: [] },
      { ...staleRow(3, IDS.w2, 'COU-PH-0002'), status: 'unchanged', errors: [] },
    ]);
    const { container } = renderApp(`/imports/${IDS.i1}`, api);
    const filters = await screen.findByRole('group', { name: 'Show rows' });
    expect(within(filters).getByRole('button', { name: 'Updated 2' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await screen.findByText('3 → 4')).toBeInTheDocument();
    expect(screen.queryByText('COU-PH-0002')).toBeNull();

    await userEvent.click(within(filters).getByRole('button', { name: 'All rows 3' }));
    expect(await screen.findByRole('link', { name: 'COU-PH-0002' })).toBeInTheDocument();
    expect(
      api.requestsTo('GET', `/metadata-imports/${IDS.i1}/rows`).at(-1)?.query.get('status'),
    ).toBeNull();
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Unchanged').nextElementSibling).toHaveTextContent('1');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('exports the refused works again from an invalid import', async () => {
    const api = new FakeAdminApi();
    api.imports.set(
      IDS.i1,
      importJob({ id: IDS.i1, status: 'invalid', rowCount: 3, errorCount: 3, startedBy: 'ed' }),
    );
    api.importRows.set(IDS.i1, [
      staleRow(2, IDS.w1, 'COU-PH-0001'),
      staleRow(3, IDS.w2, 'COU-PH-0002'),
      { ...staleRow(4, IDS.w1, 'COU-PH-0001'), row: 4 },
    ]);
    const { container, router } = renderApp(`/imports/${IDS.i1}`, api);
    const alert = (await screen.findByText('Nothing was changed')).closest('[role="alert"]');
    expect(alert).toHaveTextContent('3 rows have errors.');
    expect(
      await screen.findAllByText('version: the work was changed after this sheet was exported'),
    ).toHaveLength(3);
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Export these works again' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/exports');
    });
    expect(api.requestsTo('POST', '/exports')[0]?.body).toEqual({
      format: 'csv',
      selection: { workIds: [IDS.w1, IDS.w2] },
    });
    expect(
      api.requestsTo('GET', `/metadata-imports/${IDS.i1}/rows`).at(-1)?.query.get('status'),
    ).toBe('invalid');
  });

  it('explains a failed import with the job’s reason', async () => {
    const api = new FakeAdminApi();
    api.imports.set(
      IDS.i1,
      importJob({
        id: IDS.i1,
        status: 'failed',
        rowCount: 5,
        updatedCount: 2,
        issues: [{ code: 'job-failed', message: 'the import was stopped' }],
      }),
    );
    renderApp(`/imports/${IDS.i1}`, api);
    expect(await screen.findByText('The import failed')).toBeInTheDocument();
    expect(screen.getByText(/It stopped after updating 2 works/)).toBeInTheDocument();
    expect(screen.getByText('What went wrong')).toBeInTheDocument();
    expect(screen.getByText(/the import was stopped/)).toBeInTheDocument();
  });
});
