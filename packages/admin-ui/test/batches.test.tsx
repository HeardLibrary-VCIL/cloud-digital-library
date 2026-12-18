import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { UploadTarget } from '../src/api/upload.js';
import { droppedFiles } from '../src/components/DropZone.js';
import { SHEET_SAMPLES } from '../src/pages/batch/SheetSamples.js';
import { batch, batchRow, collection, FakeAdminApi, IDS, work } from './fake-api.js';
import { axeViolations, renderApp } from './render.js';

/** Slice U6: the batch screens on the Reading Room components. */

const tif = (name: string, size = 4) =>
  new File([new Uint8Array(size)], name, { type: 'image/tiff' });

/** A file-system entry tree as Chrome hands it to a drop (`webkitGetAsEntry`). */
function fileEntry(file: File): FileSystemFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    file: (resolve: (f: File) => void) => {
      resolve(file);
    },
  } as unknown as FileSystemFileEntry;
}

function dirEntry(name: string, children: FileSystemEntry[]): FileSystemDirectoryEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let read = false;
      return {
        // Real readers hand out entries in chunks and end with an empty one.
        readEntries: (resolve: (entries: FileSystemEntry[]) => void) => {
          resolve(read ? [] : children);
          read = true;
        },
      };
    },
  } as unknown as FileSystemDirectoryEntry;
}

function transferOf(entries: FileSystemEntry[], files: File[] = []): DataTransfer {
  return {
    types: ['Files'],
    items: entries.map((entry) => ({ kind: 'file', webkitGetAsEntry: () => entry })),
    files,
    dropEffect: 'none',
  } as unknown as DataTransfer;
}

/** An uploader the test releases by hand, to see progress mid-way. */
function heldUploader() {
  const pending: { name: string; size: number; progress: (n: number) => void; done: () => void }[] =
    [];
  const uploader = vi.fn(
    (_target: UploadTarget, body: Blob, onProgress?: (n: number) => void) =>
      new Promise<void>((resolve) => {
        pending.push({
          name: (body as File).name,
          size: body.size,
          progress: (n) => onProgress?.(n),
          done: resolve,
        });
      }),
  );
  return { uploader, pending };
}

describe('drop zones', () => {
  it('reads a dropped folder as paths below it, and loose files by name', async () => {
    const scans = dirEntry('box 1', [
      fileEntry(tif('0001.tif')),
      dirEntry('scans', [fileEntry(tif('0002.tif'))]),
    ]);
    const picked = await droppedFiles(transferOf([scans, fileEntry(tif('cover.tif'))]));
    expect(picked.map((p) => p.path).sort()).toEqual(['0001.tif', 'cover.tif', 'scans/0002.tif']);
  });

  it('falls back to the top-level files without the entries API', async () => {
    const file = tif('0003.tif');
    const transfer = {
      types: ['Files'],
      items: [{ kind: 'file', webkitGetAsEntry: () => null }],
      files: [file],
    } as unknown as DataTransfer;
    expect((await droppedFiles(transfer)).map((p) => p.path)).toEqual(['0003.tif']);
  });

  it('adds a folder dropped on the files zone and a sheet dropped on the sheet zone', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    await screen.findByRole('heading', { name: 'Box 1', level: 1 });

    const filesZone = screen.getByRole('group', { name: 'Drop the files or a folder here' });
    fireEvent.drop(filesZone, {
      dataTransfer: transferOf([dirEntry('box 1', [dirEntry('scans', [fileEntry(tif('a.tif'))])])]),
    });
    const chosen = await screen.findByRole('table', { name: 'Chosen files' });
    expect(within(chosen).getByText('scans/a.tif')).toBeInTheDocument();
    expect(screen.getByText(/^1 file chosen/)).toBeInTheDocument();

    const sheet = new File(['a,b'], 'sheet.csv', { type: 'text/csv' });
    fireEvent.drop(screen.getByText('Drop the sheet here'), {
      dataTransfer: transferOf([fileEntry(sheet)], [sheet]),
    });
    expect(await screen.findByText('sheet.csv')).toBeInTheDocument();
    expect(screen.getByLabelText('Replace sheet')).toBeInTheDocument();
    expect(screen.getByText(/^The sheet and 1 file chosen/)).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Remove the sheet' }));
    expect(screen.getByLabelText('Choose sheet')).toBeInTheDocument();
  });

  it('refuses a sheet that is not a CSV file', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    renderApp(`/batches/${IDS.b1}`, api);
    await screen.findByRole('heading', { name: 'Box 1', level: 1 });
    const scan = tif('scan.tif');
    fireEvent.drop(screen.getByText('Drop the sheet here'), {
      dataTransfer: transferOf([fileEntry(scan)], [scan]),
    });
    expect(await screen.findByText('scan.tif is not a .csv file.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
  });
});

describe('sample sheets', () => {
  it('links every bundled sample sheet and the guide from the upload panel', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    renderApp(`/batches/${IDS.b1}`, api);
    const samples = await screen.findByRole('navigation', { name: 'Sample sheets' });
    const links = within(samples).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Images', '/templates/ingest-sheet-images.csv'],
      ['Video and audio', '/templates/ingest-sheet-video-audio.csv'],
      ['Documents (PDF)', '/templates/ingest-sheet-documents.csv'],
      ['All columns', '/templates/ingest-sheet-all-columns.csv'],
      ['Column guide', '/templates/ingest-sheet-guide.md'],
    ]);
    for (const link of links) expect(link).toHaveAttribute('download');
    for (const { file } of SHEET_SAMPLES) {
      expect(existsSync(join(import.meta.dirname, '../public/templates', file))).toBe(true);
    }
  });
});

describe('batch uploads', () => {
  it('shows overall and per-file progress while uploading, and holds Validate', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    const { uploader, pending } = heldUploader();
    renderApp(`/batches/${IDS.b1}`, api, { uploader });
    await screen.findByRole('heading', { name: 'Box 1', level: 1 });
    await userEvent.upload(screen.getByLabelText('Choose files'), [
      tif('1.tif', 100),
      tif('2.tif', 100),
    ]);
    expect(screen.getAllByText('Not sent yet')).toHaveLength(2);

    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => {
      expect(pending).toHaveLength(2);
    });
    pending[0]?.progress(50);
    pending[1]?.progress(100);
    pending[1]?.done();

    expect(await screen.findByRole('progressbar', { name: 'Uploading 2 files' })).toHaveAttribute(
      'aria-valuenow',
      '75',
    );
    expect(screen.getByText(/150 B of 200 B/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Uploading 1.tif' })).toHaveAttribute(
      'aria-valuenow',
      '50',
    );
    const chosen = screen.getByRole('table', { name: 'Chosen files' });
    expect(await within(chosen).findByText('Uploaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Validate' })).toBeDisabled();

    pending[0]?.progress(100);
    pending[0]?.done();
    await screen.findByText(/Uploaded 2 files/);
    expect(screen.queryByRole('table', { name: 'Chosen files' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Validate' })).toBeEnabled();
  });

  it('reports a failed upload in the panel', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1 }));
    const uploader = vi.fn(() => Promise.reject(new Error('S3 refused the upload (AccessDenied)')));
    renderApp(`/batches/${IDS.b1}`, api, { uploader });
    await screen.findByRole('heading', { name: 'Box 1', level: 1 });
    await userEvent.upload(screen.getByLabelText('Choose files'), [tif('1.tif')]);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText('The upload did not finish')).toBeInTheDocument();
    expect(screen.getByText('S3 refused the upload (AccessDenied)')).toBeInTheDocument();
  });
});

describe('batch states', () => {
  it('walks the steps and leads an invalid batch to the corrected sheet', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, {
      ...batch({
        id: IDS.b1,
        status: 'invalid',
        rowCount: 4,
        okCount: 3,
        errorCount: 1,
        validatedAt: '2026-10-09T21:55:00.000Z',
      }),
    });
    api.batchRows.set(IDS.b1, [
      batchRow({
        row: 5,
        status: 'invalid',
        data: {
          cells: { 'titleInfo.title': 'Pikes Peak Avenue, Colorado Springs' },
          workAccessionNumber: 'PHC-0016',
          fileAccessionNumber: 'PHC-0016-01',
          filename: 'pikes-peak-avenue-colorado-springs.tif',
          role: 'A',
        },
        errors: [
          {
            code: 'metadata-invalid',
            message: 'must be an EDTF level 0 or 1 date',
            row: 5,
            column: 'originInfo.dateCreated',
          },
        ],
      }),
    ]);
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    expect(await screen.findByText('Fix 1 row before approving')).toBeInTheDocument();
    const steps = screen.getByRole('list', { name: 'Batch steps' });
    expect(within(steps).getByText(/Validate/)).toHaveTextContent('Validate: needs attention');
    expect(within(steps).getByText(/Upload sheet/)).toHaveTextContent('done');

    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('With errors').nextSibling).toHaveTextContent('1');

    const rows = await screen.findByRole('table', { name: 'Rows' });
    expect(within(rows).getByText('Pikes Peak Avenue, Colorado Springs')).toBeInTheDocument();
    expect(within(rows).getByText('PHC-0016-01 · role A')).toBeInTheDocument();
    expect(within(rows).getByText('originInfo.dateCreated')).toBeInTheDocument();
    expect(within(rows).getByText('metadata-invalid')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /With errors 1/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await axeViolations(container)).toEqual([]);

    const sheetInput = screen.getByLabelText<HTMLInputElement>('Choose sheet');
    const click = vi.spyOn(sheetInput, 'click');
    await userEvent.click(screen.getByRole('button', { name: 'Upload corrected sheet' }));
    expect(click).toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: /All rows 4/ }));
    await waitFor(() => {
      expect(
        api.requestsTo('GET', `/batches/${IDS.b1}/rows`).some((r) => !r.query.has('status')),
      ).toBe(true);
    });
  });

  it("shows a valid row's warnings without counting them as errors", async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1, status: 'valid', rowCount: 1, okCount: 1 }));
    api.batchRows.set(IDS.b1, [
      batchRow({
        row: 2,
        status: 'valid',
        data: {
          cells: { 'titleInfo.title': 'Yellowstone', abstract: 'Old Faithful | Mammoth' },
          workAccessionNumber: 'SAMPLE-1',
          fileAccessionNumber: 'SAMPLE-1-01',
          filename: 'yellowstone.tif',
          role: 'A',
          warnings: [
            {
              code: 'free-text-split',
              row: 2,
              column: 'abstract',
              message:
                'is split at "|" into 2 abstracts; if the "|" belongs to the text, write "\\|" instead',
            },
          ],
        },
        errors: [],
      }),
    ]);
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    const rows = await screen.findByRole('table', { name: 'Rows' });
    // The Problem column appears once the rows have loaded.
    expect(await within(rows).findByRole('columnheader', { name: 'Problem' })).toBeInTheDocument();
    expect(within(rows).getByText(/is split at "\|" into 2 abstracts/)).toHaveTextContent(
      /^Warning: is split at/,
    );
    expect(within(rows).getByText('free-text-split')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve and ingest' })).toBeEnabled();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('says exactly what approving does, and cancels without approving', async () => {
    const api = new FakeAdminApi();
    api.batches.set(IDS.b1, batch({ id: IDS.b1, status: 'valid', rowCount: 4, okCount: 4 }));
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and ingest' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve and ingest 4 files?' });
    expect(dialog).toHaveTextContent(/creates 4 file sets and their works/);
    expect(dialog).toHaveTextContent(/Otherwise new works arrive unpublished/);
    expect(await axeViolations(container)).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)).toHaveLength(0);
  });

  it('approves with completion options: publish, and add to a collection', async () => {
    const api = new FakeAdminApi();
    api.addCollection(collection({ id: IDS.c1, slug: 'met', title: 'The Met' }));
    api.batches.set(
      IDS.b1,
      batch({
        id: IDS.b1,
        status: 'valid',
        rowCount: 4,
        okCount: 4,
        validatedAt: '2026-10-09T21:55:00.000Z',
      }),
    );
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and ingest' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve and ingest 4 files?' });
    expect(
      within(dialog).getByRole('checkbox', { name: /Transcribe speech in video and audio/ }),
    ).toBeChecked();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Publish it/ }));
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add it to a collection (optional)' }),
      'Met',
    );
    await userEvent.click(await screen.findByRole('option', { name: /The Met/ }));
    expect(await axeViolations(container)).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)).toHaveLength(1);
    });
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)[0]?.body).toEqual({
      publishOnCompletion: true,
      processing: { transcribe: true },
      collectionId: IDS.c1,
    });
    const summary = await screen.findByRole('region', { name: 'Summary' });
    expect(
      await within(summary).findByText('It is published and added to The Met'),
    ).toBeInTheDocument();
    expect(within(summary).getByText('Transcription')).toBeInTheDocument();
    expect(within(summary).getByText('On')).toBeInTheDocument();
  });

  it('approves without transcription when the approver unticks it', async () => {
    const api = new FakeAdminApi();
    api.batches.set(
      IDS.b1,
      batch({
        id: IDS.b1,
        status: 'valid',
        rowCount: 1,
        okCount: 1,
        validatedAt: '2026-10-09T21:55:00.000Z',
        rowCounts: { valid: 1 },
      }),
    );
    renderApp(`/batches/${IDS.b1}`, api);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve and ingest' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve and ingest 1 file?' });
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: /Transcribe speech in video and audio/ }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)).toHaveLength(1);
    });
    expect(api.requestsTo('POST', `/batches/${IDS.b1}/approve`)[0]?.body).toEqual({
      publishOnCompletion: false,
      processing: { transcribe: false },
    });
    const summary = await screen.findByRole('region', { name: 'Summary' });
    expect(await within(summary).findByText('Off')).toBeInTheDocument();
  });

  it('publishes every work of a finished batch', async () => {
    const api = new FakeAdminApi();
    api.addWork(work({ id: IDS.w1 }));
    api.batches.set(
      IDS.b1,
      batch({
        id: IDS.b1,
        status: 'completed',
        rowCount: 2,
        okCount: 2,
        validatedAt: '2026-10-09T21:55:00.000Z',
        approvedAt: '2026-10-09T21:58:00.000Z',
        rowCounts: { completed: 2 },
      }),
    );
    api.batchRows.set(IDS.b1, [
      batchRow({ row: 2, status: 'completed', workId: IDS.w1 }),
      batchRow({ row: 3, status: 'completed', workId: IDS.w1 }),
    ]);
    renderApp(`/batches/${IDS.b1}`, api);
    const bar = await screen.findByRole('group', { name: 'Bulk actions' });
    expect(bar).toHaveTextContent('All works of the batch:');
    await userEvent.click(within(bar).getByRole('button', { name: 'Publish' }));
    expect(await screen.findByText('Published 1 work.')).toBeInTheDocument();
    expect(api.requestsTo('POST', '/works/publish').map((r) => r.body)).toEqual([
      { batchId: IDS.b1 },
    ]);
    expect(
      within(screen.getByRole('region', { name: 'Summary' })).getByText('It is left unpublished'),
    ).toBeInTheDocument();
  });

  it('shows processing counts and the outcome of a batch that finished with errors', async () => {
    const api = new FakeAdminApi();
    api.batches.set(
      IDS.b1,
      batch({
        id: IDS.b1,
        status: 'completed_with_errors',
        rowCount: 4,
        okCount: 4,
        validatedAt: '2026-10-09T21:55:00.000Z',
        approvedAt: '2026-10-09T21:58:00.000Z',
        approvedBy: 'demo-editor',
        rowCounts: { completed: 3, failed: 1 },
      }),
    );
    api.batchRows.set(IDS.b1, [
      batchRow({
        row: 2,
        status: 'failed',
        workId: IDS.w1,
        errors: [{ code: 'pyramid-failed', message: 'the image could not be tiled' }],
      }),
    ]);
    const { container } = renderApp(`/batches/${IDS.b1}`, api);
    expect(await screen.findByRole('progressbar', { name: 'Files processed' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
    expect(screen.getByText('1 of 4 files failed; see the rows below.')).toBeInTheDocument();
    expect(screen.getByText(/Started .* by demo-editor/)).toBeInTheDocument();
    const rows = await screen.findByRole('table', { name: 'Rows' });
    expect(within(rows).getByRole('link', { name: 'COU-1' })).toHaveAttribute(
      'href',
      `/works/${IDS.w1}`,
    );
    expect(api.requestsTo('GET', `/batches/${IDS.b1}/rows`)[0]?.query.get('status')).toBe('failed');
    expect(screen.queryByRole('region', { name: 'Sheet and files' })).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('batches list', () => {
  it('shows the create error in the dialog and keeps it open', async () => {
    const api = new FakeAdminApi();
    api.overrides.set(
      'POST /batches',
      () =>
        new Response(JSON.stringify({ title: 'Too many open batches', status: 409 }), {
          status: 409,
          headers: { 'content-type': 'application/problem+json' },
        }),
    );
    const { container } = renderApp('/batches', api);
    await userEvent.click(await screen.findByRole('button', { name: 'Create batch' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create batch' });
    expect(await axeViolations(container)).toEqual([]);
    await userEvent.type(within(dialog).getByLabelText('Label'), 'Box 8{Enter}');
    expect(await within(dialog).findByText('The batch was not created')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Create batch' })).toBeInTheDocument();
  });
});
