import { Loader2Icon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, validationErrors, type Visibility, type WorkType } from '../api/client.js';
import { useCreateWork } from '../api/queries.js';
import { useBreadcrumbs, useNotify } from '../app/context.js';
import { FormField, Input, Select } from '../components/form.js';
import { VISIBILITY_OPTIONS, WORK_TYPE_OPTIONS } from '../components/labels.js';
import { PageHeader, SectionTitle } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { Button } from '@/components/ui/button';

/** Creates a work from an accession number and its title; the rest is edited afterwards. */
export function NewWorkPage() {
  useBreadcrumbs([
    { text: 'Works', href: '/works' },
    { text: 'Create work', href: '/works/new' },
  ]);
  const navigate = useNavigate();
  const notify = useNotify();
  const create = useCreateWork();
  const [accessionNumber, setAccessionNumber] = useState('');
  const [title, setTitle] = useState('');
  const [workType, setWorkType] = useState<WorkType>('image');
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [submitted, setSubmitted] = useState(false);

  const serverErrors = validationErrors(create.error);
  const accessionError =
    submitted && accessionNumber.trim() === ''
      ? 'Enter the accession number.'
      : (serverErrors.get('/accessionNumber') ??
        (create.error instanceof ApiError && create.error.status === 409
          ? 'Another work already has this accession number.'
          : undefined));
  const titleError =
    submitted && title.trim() === ''
      ? 'Enter the title.'
      : serverErrors.get('/mods/titleInfo/0/title');

  const submit = () => {
    setSubmitted(true);
    if (accessionNumber.trim() === '' || title.trim() === '') return;
    create.mutate(
      {
        accessionNumber: accessionNumber.trim(),
        mods: { titleInfo: [{ title: title.trim() }] },
        workType,
        visibility,
      },
      {
        onSuccess: (work) => {
          notify({ type: 'success', content: `Created ${work.accessionNumber}.` });
          void navigate(`/works/${work.id}`);
        },
      },
    );
  };

  const otherError =
    create.error !== null &&
    serverErrors.size === 0 &&
    !(create.error instanceof ApiError && create.error.status === 409);

  return (
    <div className="grid gap-6">
      <PageHeader title="Create work" />
      <form
        noValidate
        className="rounded-xl border bg-card shadow-xs"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <SectionTitle
          className="px-5 pt-4"
          description="Start with the accession number and title; the full MODS record is edited next."
        >
          New work
        </SectionTitle>
        <div className="grid max-w-2xl gap-5 px-5 py-4">
          <FormField
            label="Accession number"
            required
            description="Unique; e.g. COU-PH-0001"
            error={accessionError}
          >
            {(control) => (
              <Input
                {...control}
                value={accessionNumber}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                onChange={(event) => {
                  setAccessionNumber(event.target.value);
                }}
              />
            )}
          </FormField>
          <FormField label="Title" required error={titleError}>
            {(control) => (
              <Input
                {...control}
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                }}
              />
            )}
          </FormField>
          <div className="grid gap-5 sm:grid-cols-2">
            <FormField label="Work type">
              {(control) => (
                <Select
                  {...control}
                  options={WORK_TYPE_OPTIONS}
                  value={workType}
                  onValueChange={(value) => {
                    setWorkType(value as WorkType);
                  }}
                />
              )}
            </FormField>
            <FormField label="Visibility">
              {(control) => (
                <Select
                  {...control}
                  options={VISIBILITY_OPTIONS}
                  value={visibility}
                  onValueChange={(value) => {
                    setVisibility(value as Visibility);
                  }}
                />
              )}
            </FormField>
          </div>
          {otherError && <ProblemAlert error={create.error} header="The work was not created" />}
        </div>
        <div className="flex justify-end gap-2 border-t px-5 py-3">
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              void navigate('/works');
            }}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={create.isPending}>
            {create.isPending && <Loader2Icon aria-hidden="true" className="animate-spin" />}
            Create work
          </Button>
        </div>
      </form>
    </div>
  );
}
