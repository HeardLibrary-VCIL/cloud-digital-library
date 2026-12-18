import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { UploadTarget } from '../src/api/upload.js';
import { batch, batchRow, exportJob, FakeAdminApi, IDS, importJob } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

/** Records presigned uploads instead of sending them; reports full progress. */
function fakeUploader() {
  const uploads: { url: string; headers: Readonly<Record<string, string>>; name: string }[] = [];
  const uploader = vi.fn((target: UploadTarget, body: Blob, onProgress?: (n: number) => void) => {
    uploads.push({ url: target.url, headers: target.headers, name: (body as File).name });
    onProgress?.(body.size);
    return Promise.resolve();
  });
  return { uploader, uploads };
}

const tif = (name: string) =>
  new File([new Uint8Array([0x49, 0x49, 0x2a, 0])], name, { type: 'image/tiff' });
const sheet = () => new File(['work_accession_number,...'], 'sheet.csv', { type: 'text/csv' });

describe('batches list', () => {
  it('lists batches and creates one with an idempotency key', async () => {
    const api = new FakeAdminApi();
    api.batches.set('01990000-0000-7000-8000-0000000000b0', {
      ...batch({
        id: '01990000-0000-7000-8000-0000000000b0',
        label: 'Postcards',
        status: 'invalid',
      }),
      rowCount: 3,
      errorCount: 1,
    });
    const { container, router } = renderApp('/batches', api);
    expect(await screen.findByRole('link', { name: 'Postcards' })).toBeInTheDocument();
    expect(screen.getByText('Invalid')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Create batch' }));
    await userEvent.type(screen.getByLabelText('Label'), 'Box 7');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/batches/${IDS.b1}`);
    });
    const post = api.requestsTo('POST', '/batches')[0];
    expect(post?.body).toEqual({ label: 'Box 7' });
    expect(post?.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('hides create for viewers', async () => {
    renderApp('/batches', new FakeAdminApi().as('viewer'));
    await screen.findByText('No batches yet');
    expect(screen.queryByRole('button', { name: 'Create batch' })).toBeNull();
  });
});

describe('batch page', () => {
  it('uploads the sheet and a folder of files with presigned URLs, then validates', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    const { uploader, uploads } = fakeUploader();
    const { container } = renderApp(`/batches/${IDS.b1}`, api, { uploader });
    await screen.findByRole('heading', { name: 'Box 1' });

    await userEvent.upload(screen.getByLabelText('Choose sheet'), sheet());
    const folder = tif('0001.tif');
    Object.defineProperty(folder, 'webkitRelativePath', { value: 'box 1/scans/0001.tif' });
    await userEvent.upload(screen.getByLabelText('Folder of files'), [folder]);
    await userEvent.upload(screen.getByLabelText('Choose files'), [tif('0002.tif')]);
    expect(screen.getByText('scans/0001.tif')).toBeInTheDocument();
    expect(screen.getByText('0002.tif')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await screen.findByText(/Uploaded the sheet and 2 files/);
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/uploads`)[0]?.body).toEqual({
      sheet: { size: sheet().size },
      files: [
        { path: '0002.tif', contentType: 'image/tiff', size: 4 },
        { path: 'scans/0001.tif', contentType: 'image/tiff', size: 4 },
      ],
    });
    expect(uploads.map((u) => [u.name, u.headers['content-type']]).sort()).toEqual([
      ['0001.tif', 'image/tiff'],
      ['0002.tif', 'image/tiff'],
      ['sheet.csv', 'text/csv'],
    ]);
    expect(uploads.find((u) => u.name === '0001.tif')?.url).toContain(
      `batches/${IDS.b1}/files/scans/0001.tif`,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Validate' }));
    expect(await screen.findByText('Validating the sheet and files…')).toBeInTheDocument();
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/validate`)).toHaveLength(1);
  });

  it('shows sheet issues and the invalid rows with their errors', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, {
      ...batch({ id: IDS.b1, status: 'invalid', rowCount: 2, okCount: 1, errorCount: 1 }),
      issues: [],
    });
    api.batchRows.set(IDS.b1, [
      batchRow({ row: 2 }),
      batchRow({
        row: 3,
        status: 'invalid',
        errors: [
          {
            code: 'file-missing',
            message: 'was not uploaded to this batch',
            row: 3,
            column: 'filename',
          },
        ],
      }),
    ]);
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    const rows = await screen.findByRole('table', { name: 'Rows' });
    expect(await within(rows).findByText('was not uploaded to this batch')).toBeInTheDocument();
    expect(within(rows).getByText('filename')).toBeInTheDocument();
    expect(api.requestsTo('GET', `/batches/${IDS.b1}/rows`)[0]?.query.get('status')).toBe(
      'invalid',
    );
    expect(screen.getByRole('button', { name: 'Approve and ingest' })).toBeDisabled();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('approves a valid batch with If-Match after confirming, and shows progress', async () => {
    const api = new FakeAdminApi();
    api.batches.set(
      IDS.b1,
      batch({ id: IDS.b1, status: 'valid', rowCount: 4, okCount: 4, version: 5 }),
    );
    renderApp(`/batches/${IDS.b1}`, api);
    await screen.findByText('The batch is valid');
    await userEvent.click(screen.getByRole('button', { name: 'Approve and ingest' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await screen.findByText('Approved: processing has started.');
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)[0]?.headers.get('if-match')).toBe(
      '"5"',
    );

    const current = api.batches.get(IDS.b1);
    if (current) {
      api.batches.set(IDS.b1, {
        ...current,
        status: 'running',
        rowCounts: { ...current.rowCounts, completed: 2, failed: 1, processing: 1 },
      });
    }
    expect(
      await screen.findByText(/3 of 4 files · 1 failed/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  it('is read-only for viewers', async () => {
    const api = new FakeAdminApi().as('viewer');
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    renderApp(`/batches/${IDS.b1}`, api);
    await screen.findByRole('heading', { name: 'Box 1' });
    expect(screen.queryByRole('button', { name: 'Upload' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Validate' })).toBeNull();
  });
});

describe('exports page', () => {
  it('exports the works search as CSV and downloads a finished export', async () => {
    const api = new FakeAdminApi();
    api.exports.set(
      '01990000-0000-7000-8000-0000000000e0',
      exportJob({
        id: '01990000-0000-7000-8000-0000000000e0',
        status: 'completed',
        fileName: 'cdl-works-2026-10-08-000000e0.csv',
        size: 2048,
        workCount: 12,
      }),
    );
    const openUrl = vi.fn();
    const { container } = renderApp('/exports?q=flatirons', api, { openUrl });
    expect(await screen.findByDisplayValue('flatirons')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(
      await screen.findByRole('button', { name: 'Download cdl-works-2026-10-08-000000e0.csv' }),
    );
    await waitFor(() => {
      expect(openUrl).toHaveBeenCalledWith(
        'https://artifacts.example/exports/01990000-0000-7000-8000-0000000000e0/f.csv',
      );
    });

    await userEvent.click(screen.getByRole('radio', { name: /MODS XML/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    await screen.findByText(/Export started/);
    expect(api.requestsTo('POST', '/exports')[0]?.body).toEqual({
      format: 'mods',
      selection: { q: 'flatirons' },
    });
  });

  it('is linked from the works search', async () => {
    const api = new FakeAdminApi();
    const { router } = renderApp('/works', api);
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search works' }), 'ridge');
    const link = await screen.findByRole('link', { name: 'Export results' });
    expect(link).toHaveAttribute('href', '/exports?q=ridge');
    await userEvent.click(link);
    await waitFor(() => {
      expect(router.state.location.search).toBe('?q=ridge');
    });
  });
});

describe('imports', () => {
  it('uploads the edited sheet, starts the import and opens it', async () => {
    const api = new FakeAdminApi();
    const { uploader, uploads } = fakeUploader();
    const { container, router } = renderApp('/imports', api, { uploader });
    expect(await screen.findByText('No imports yet')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
    const file = new File(['id,version,titleInfo.title\r\n'], 'edits.csv', { type: 'text/csv' });
    await userEvent.upload(screen.getByLabelText('Choose sheet'), file);
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/imports/${IDS.i1}`);
    });
    expect(api.requestsTo('POST', '/metadata-imports')[0]?.body).toEqual({
      label: 'edits.csv',
      sheet: { size: file.size },
    });
    expect(uploads).toEqual([
      {
        url: `https://ingest.example/imports/${IDS.i1}/sheet.csv?X-Amz-Signature=x`,
        headers: { 'content-type': 'text/csv' },
        name: 'edits.csv',
      },
    ]);
    expect(api.requestsTo('POST', `/metadata-imports/${IDS.i1}/start`)).toHaveLength(1);
    expect(await screen.findByText('Checking every row against the works…')).toBeInTheDocument();
  });

  it('shows an invalid import with its per-row errors', async () => {
    const api = new FakeAdminApi();
    api.imports.set(
      IDS.i1,
      importJob({ id: IDS.i1, status: 'invalid', rowCount: 2, errorCount: 1, startedBy: 'ed' }),
    );
    api.importRows.set(IDS.i1, [
      {
        row: 3,
        status: 'invalid',
        workId: IDS.w1,
        accessionNumber: 'COU-PH-0001',
        expectedVersion: 1,
        newVersion: null,
        errors: [
          {
            code: 'version-stale',
            message: 'the work was changed after this sheet was exported',
            row: 3,
            column: 'version',
          },
        ],
      },
    ]);
    const { container } = renderApp(`/imports/${IDS.i1}`, api);
    expect(await screen.findByText('Nothing was changed')).toBeInTheDocument();
    expect(
      await screen.findByText('version: the work was changed after this sheet was exported'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'COU-PH-0001' })).toHaveAttribute(
      'href',
      `/works/${IDS.w1}`,
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it('reports a completed import', async () => {
    const api = new FakeAdminApi().as('viewer');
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
      {
        row: 2,
        status: 'updated',
        workId: IDS.w1,
        accessionNumber: 'COU-PH-0001',
        expectedVersion: 1,
        newVersion: 2,
        errors: [],
      },
    ]);
    renderApp(`/imports/${IDS.i1}`, api);
    expect(await screen.findByText('Import completed')).toBeInTheDocument();
    expect(await screen.findByText('1 → 2')).toBeInTheDocument();
  });
});
