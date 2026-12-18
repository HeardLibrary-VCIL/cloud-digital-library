import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { ConfirmDialog } from '../src/components/ConfirmDialog.js';
import { useCursorPages } from '../src/components/cursor-pages.js';
import { DataTable, type DataTableColumn } from '../src/components/DataTable.js';
import { EmptyState } from '../src/components/EmptyState.js';
import {
  Combobox,
  FormField,
  Input,
  MultiCombobox,
  Select,
  Textarea,
  type Option,
} from '../src/components/form.js';
import { PageHeader } from '../src/components/PageHeader.js';
import { ProblemAlert } from '../src/components/ProblemAlert.js';
import { StatusBadge } from '../src/components/StatusBadge.js';
import { axeViolations } from './render.js';

interface Row {
  id: string;
  title: string;
}

const COLUMNS: DataTableColumn<Row>[] = [
  { id: 'title', header: 'Title', cell: (row) => row.title },
  { id: 'id', header: 'Id', cell: (row) => row.id, className: 'text-right' },
];

describe('DataTable', () => {
  it('lists rows under named columns', async () => {
    const { container } = render(
      <DataTable
        label="Works"
        columns={COLUMNS}
        items={[{ id: 'a', title: 'Marshall Pass' }]}
        getRowId={(row) => row.id}
      />,
    );
    const table = screen.getByRole('table', { name: 'Works' });
    expect(within(table).getByRole('columnheader', { name: 'Title' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: 'Marshall Pass' })).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('announces loading, shows the empty state and the problem with Retry', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <DataTable
        label="Works"
        columns={COLUMNS}
        items={undefined}
        getRowId={(row) => row.id}
        loading
        loadingText="Loading works"
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading works');
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');

    rerender(
      <DataTable
        label="Works"
        columns={COLUMNS}
        items={[]}
        getRowId={(row) => row.id}
        empty={<EmptyState title="No works yet" description="Create one." />}
      />,
    );
    expect(screen.getByText('No works yet')).toBeInTheDocument();
    // Without column headings, which would scroll the message sideways on a phone.
    expect(screen.queryByRole('table')).toBeNull();

    rerender(
      <DataTable
        label="Works"
        columns={COLUMNS}
        items={undefined}
        getRowId={(row) => row.id}
        error={new ApiError(503, undefined)}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('The database is waking up');
    expect(screen.queryByRole('table')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('pages over keyset cursors with Previous and Next', async () => {
    const pages: Record<string, { items: Row[]; next: string | null }> = {
      first: { items: [{ id: '1', title: 'One' }], next: 'c2' },
      c2: { items: [{ id: '2', title: 'Two' }], next: null },
    };
    function Paged() {
      const cursors = useCursorPages();
      const page = pages[cursors.cursor ?? 'first'];
      return (
        <DataTable
          label="Works"
          columns={COLUMNS}
          items={page?.items}
          getRowId={(row) => row.id}
          pagination={{ pages: cursors, nextCursor: page?.next }}
        />
      );
    }
    render(<Paged />);
    const pager = screen.getByRole('navigation', { name: 'Pages' });
    expect(within(pager).getByText('Page 1')).toBeInTheDocument();
    expect(within(pager).getByRole('button', { name: 'Previous' })).toBeDisabled();
    await userEvent.click(within(pager).getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('cell', { name: 'Two' })).toBeInTheDocument();
    expect(within(pager).getByText('Page 2')).toBeInTheDocument();
    expect(within(pager).getByRole('button', { name: 'Next' })).toBeDisabled();
    await userEvent.click(within(pager).getByRole('button', { name: 'Previous' }));
    expect(screen.getByRole('cell', { name: 'One' })).toBeInTheDocument();
  });
});

describe('ConfirmDialog', () => {
  function Harness(props: { busy?: boolean; onConfirm: () => void }) {
    const [open, setOpen] = useState(true);
    return (
      <ConfirmDialog
        open={open}
        title="Delete work?"
        confirmLabel="Delete work"
        tone="danger"
        busy={props.busy ?? false}
        onConfirm={props.onConfirm}
        onCancel={() => {
          setOpen(false);
        }}
      >
        Delete <b>Marshall Pass</b>? This cannot be undone.
      </ConfirmDialog>
    );
  }

  it('asks in an alert dialog, confirms or cancels', async () => {
    const onConfirm = vi.fn();
    const { baseElement } = render(<Harness onConfirm={onConfirm} />);
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete work?' });
    expect(dialog).toHaveAccessibleDescription(/This cannot be undone/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete work' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(await axeViolations(baseElement)).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('blocks both buttons while busy', async () => {
    render(<Harness busy onConfirm={vi.fn()} />);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Delete work' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });
});

const VISIBILITY: Option[] = [
  { value: 'private', label: 'Private', description: 'Staff only' },
  { value: 'institution', label: 'Institution', description: 'CU users only' },
  { value: 'public', label: 'Public', description: 'Anyone, once published' },
];

const RELATORS: Option[] = [
  { value: 'aut', label: 'Author', description: 'aut', group: 'Creators' },
  { value: 'ill', label: 'Illustrator', description: 'ill', group: 'Creators' },
  { value: 'pht', label: 'Photographer', description: 'pht', group: 'Creators' },
  { value: 'pbl', label: 'Publisher', description: 'pbl', group: 'Production' },
];

describe('form primitives', () => {
  it('labels inputs, marks required ones and wires errors and hints', async () => {
    const { container } = render(
      <form aria-label="Work">
        <FormField label="Title" required error="Enter a title.">
          {(control) => <Input {...control} defaultValue="" />}
        </FormField>
        <FormField label="Note" optional description="Shown on the public page.">
          {(control) => <Textarea {...control} />}
        </FormField>
      </form>,
    );
    const title = screen.getByLabelText(/^Title/);
    expect(title).toBeRequired();
    expect(title).toBeInvalid();
    expect(title).toHaveAccessibleDescription('Enter a title.');
    const note = screen.getByRole('textbox', { name: 'Note (optional)' });
    expect(note).toHaveAccessibleDescription('Shown on the public page.');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('Select: picks one option by its label', async () => {
    function Harness() {
      const [value, setValue] = useState<string | null>('private');
      return (
        <FormField label="Visibility">
          {(control) => (
            <Select {...control} options={VISIBILITY} value={value} onValueChange={setValue} />
          )}
        </FormField>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('combobox', { name: 'Visibility' });
    expect(trigger).toHaveTextContent('Private');
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('option', { name: /Public/ }));
    expect(trigger).toHaveTextContent('Public');
  });

  it('Combobox: filters a long list by typing and shows groups', async () => {
    const onValueChange = vi.fn();
    render(
      <FormField label="Role">
        {(control) => (
          <Combobox {...control} options={RELATORS} value={null} onValueChange={onValueChange} />
        )}
      </FormField>,
    );
    const input = screen.getByRole('combobox', { name: 'Role' });
    await userEvent.type(input, 'ill');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('Creators')).toBeInTheDocument();
    expect(within(listbox).queryByText('Publisher')).toBeNull();
    await userEvent.click(within(listbox).getByRole('option', { name: /Illustrator/ }));
    expect(onValueChange).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'ill' }),
      expect.anything(),
    );
  });

  it('MultiCombobox: adds and removes chips', async () => {
    function Harness() {
      const [value, setValue] = useState<Option[]>(RELATORS.slice(0, 1));
      return (
        <FormField label="Roles">
          {(control) => (
            <MultiCombobox {...control} options={RELATORS} value={value} onValueChange={setValue} />
          )}
        </FormField>
      );
    }
    render(<Harness />);
    expect(screen.getByText('Author')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('combobox', { name: 'Roles' }), 'Pub');
    await userEvent.click(await screen.findByRole('option', { name: /Publisher/ }));
    expect(screen.getAllByRole('button', { name: /Remove/ })).toHaveLength(2);
  });
});

describe('page pieces', () => {
  it('PageHeader: one h1 with eyebrow, description, facts and actions', () => {
    render(
      <PageHeader
        eyebrow="Work"
        title="Marshall Pass, Colorado"
        description="Photochrom print"
        meta={['PHC-0007', 'Version 5']}
        actions={<button type="button">Export</button>}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Marshall Pass, Colorado' }));
    expect(screen.getByText('PHC-0007')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument();
  });

  it('StatusBadge: the label is visible text with a decorative icon', () => {
    render(
      <>
        <StatusBadge tone="error">Invalid</StatusBadge>
        <StatusBadge tone="success" appearance="pill">
          Public
        </StatusBadge>
      </>,
    );
    expect(screen.getByText('Invalid').querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('Public')).toHaveAttribute('data-slot', 'badge');
  });

  it('ProblemAlert: a stale edit offers Reload', async () => {
    const onRetry = vi.fn();
    render(<ProblemAlert error={new ApiError(412, undefined)} onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Someone else changed this');
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onRetry).toHaveBeenCalled();
  });
});
