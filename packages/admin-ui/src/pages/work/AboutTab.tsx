import { InfoIcon, Loader2Icon, SaveIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  validationErrors,
  type ModsRecord,
  type Visibility,
  type Work,
  type WorkBehavior,
  type WorkPatch,
  type WorkType,
} from '../../api/client.js';
import { useProfile, useUpdateWork } from '../../api/queries.js';
import { useCan, useNotify } from '../../app/context.js';
import { FormField, Input, Select } from '../../components/form.js';
import { FormSection } from '../../components/FormSection.js';
import {
  BEHAVIOR_OPTIONS,
  VISIBILITY_OPTIONS,
  WORK_TYPE_OPTIONS,
} from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SaveBar } from '../../components/SaveBar.js';
import { SectionIndex } from '../../components/SectionIndex.js';
import { prune, validate, type Json } from '../../profile/form-model.js';
import {
  initiallyExpanded,
  NONE,
  ProfileForm,
  profileSections,
  sectionsWithErrors,
} from '../../profile/ProfileForm.js';
import { WorkRecordCard } from './WorkRecordCard.js';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';

interface Draft {
  readonly accessionNumber: string;
  readonly workType: WorkType;
  readonly behavior: WorkBehavior | null;
  readonly visibility: Visibility;
  readonly published: boolean;
  readonly mods: Json;
}

function draftOf(work: Work): Draft {
  return {
    accessionNumber: work.accessionNumber,
    workType: work.workType,
    behavior: work.behavior,
    visibility: work.visibility,
    published: work.published,
    mods: work.mods,
  };
}

/** The fields that differ from the saved work, as a PATCH body; empty when nothing changed. */
export function patchOf(work: Work, draft: Draft): WorkPatch {
  const mods = prune(draft.mods) ?? {};
  return {
    ...(draft.accessionNumber.trim() !== work.accessionNumber
      ? { accessionNumber: draft.accessionNumber.trim() }
      : {}),
    ...(draft.workType !== work.workType ? { workType: draft.workType } : {}),
    ...(draft.behavior !== work.behavior ? { behavior: draft.behavior } : {}),
    ...(draft.visibility !== work.visibility ? { visibility: draft.visibility } : {}),
    ...(draft.published !== work.published ? { published: draft.published } : {}),
    ...(JSON.stringify(mods) !== JSON.stringify(work.mods)
      ? { mods: mods as unknown as ModsRecord }
      : {}),
  };
}

/** How many fields a patch changes: each work field, and each top-level MODS element. */
function changeCount(work: Work, patch: WorkPatch): number {
  const { mods, ...fields } = patch;
  let count = Object.keys(fields).length;
  if (mods !== undefined) {
    const before = work.mods as unknown as Record<string, unknown>;
    const after = mods as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) count += 1;
    }
  }
  return count;
}

const plural = (count: number, one: string) => `${String(count)} ${one}${count === 1 ? '' : 's'}`;

const WORK_SECTION = 'section-work';

/**
 * The About tab: work fields and the profile-driven MODS form, saved with If-Match. The parent
 * keys it by work version, so a new version (our save, a reload after 412) starts a new draft
 * while background refetches of the same version keep it. Wide screens show a section index
 * ("On this page") on the left and the record card on the right; the save bar stays in view.
 */
export function AboutTab({
  work,
  etag,
  onReload,
}: {
  work: Work;
  etag: string;
  onReload: () => void;
}) {
  const profile = useProfile();
  const canEdit = useCan('editor');
  const update = useUpdateWork(work.id);
  const notify = useNotify();
  const [draft, setDraft] = useState<Draft>(() => draftOf(work));
  const [attempted, setAttempted] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>();
  const [focusRequest, setFocusRequest] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const publishedId = useId();
  const patch = useMemo(() => patchOf(work, draft), [work, draft]);
  const dirty = Object.keys(patch).length > 0;

  const clientErrors = useMemo(() => validate(draft.mods), [draft.mods]);
  const serverErrors = validationErrors(update.error);
  const modsErrors = new Map<string, string>();
  if (attempted) for (const [pointer, message] of clientErrors) modsErrors.set(pointer, message);
  for (const [pointer, message] of serverErrors) {
    if (pointer.startsWith('/mods/')) modsErrors.set(pointer.slice('/mods'.length), message);
  }
  const accessionError =
    draft.accessionNumber.trim() === ''
      ? 'Enter the accession number.'
      : (serverErrors.get('/accessionNumber') ??
        (update.error instanceof ApiError && update.error.status === 409
          ? 'Another work already has this accession number.'
          : undefined));
  const toFix = clientErrors.size + (accessionError !== undefined ? 1 : 0);

  // Sections start open when they have content; the user (or the index) opens the rest.
  const expanded: ReadonlySet<string> =
    opened ??
    new Set([WORK_SECTION, ...(profile.data ? initiallyExpanded(profile.data, work.mods) : [])]);
  const setOpen = (ids: readonly string[], open: boolean) => {
    const next = new Set(expanded);
    for (const id of ids) {
      if (open) next.add(id);
      else next.delete(id);
    }
    setOpened(next);
  };

  /** Opens the sections holding `errors` and focuses the first invalid field. */
  const revealErrors = (errors: ReadonlyMap<string, string>, accession: boolean) => {
    setOpen(
      [
        ...(accession ? [WORK_SECTION] : []),
        ...(profile.data ? sectionsWithErrors(profile.data, errors) : []),
      ],
      true,
    );
    setFocusRequest((n) => n + 1);
  };
  useEffect(() => {
    if (focusRequest === 0) return;
    const frame = requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [focusRequest]);

  const save = () => {
    setAttempted(true);
    if (clientErrors.size > 0 || accessionError !== undefined) {
      revealErrors(clientErrors, accessionError !== undefined);
      return;
    }
    if (!dirty) return;
    update.mutate(
      { patch, etag },
      {
        onSuccess: ({ data }) => {
          notify({ type: 'success', content: `Saved version ${String(data.version)}.` });
        },
        onError: (error) => {
          const errors = validationErrors(error);
          if (errors.size === 0) return;
          const mods = new Map<string, string>();
          for (const [pointer, message] of errors) {
            if (pointer.startsWith('/mods/')) mods.set(pointer.slice('/mods'.length), message);
          }
          revealErrors(mods, errors.has('/accessionNumber'));
        },
      },
    );
  };

  const stale = update.error instanceof ApiError && update.error.status === 412;
  const showGeneric =
    update.error !== null && serverErrors.size === 0 && !stale && accessionError === undefined;
  const changes = changeCount(work, patch);
  const fixing = attempted && toFix > 0;
  const status = fixing
    ? `${dirty ? `${plural(changes, 'unsaved change')} · ` : ''}Fix the ${plural(toFix, 'highlighted field')} before saving.`
    : dirty
      ? `${plural(changes, 'unsaved change')} · saves as version ${String(work.version + 1)}`
      : 'No unsaved changes';

  const workSection = (
    <FormSection
      id={WORK_SECTION}
      title="Work"
      problems={canEdit && accessionError !== undefined ? 1 : 0}
      open={expanded.has(WORK_SECTION)}
      onOpenChange={(open) => {
        setOpen([WORK_SECTION], open);
      }}
    >
      <div className="@container">
        <div className="grid gap-x-6 gap-y-5 @lg:grid-cols-2">
          <FormField label="Accession number" error={canEdit ? accessionError : undefined}>
            {(control) => (
              <Input
                {...control}
                value={draft.accessionNumber}
                readOnly={!canEdit}
                className="font-mono text-[13px]"
                onChange={(event) => {
                  setDraft({ ...draft, accessionNumber: event.target.value });
                }}
              />
            )}
          </FormField>
          <FormField label="Visibility">
            {(control) => (
              <Select
                {...control}
                options={VISIBILITY_OPTIONS}
                value={draft.visibility}
                disabled={!canEdit}
                onValueChange={(value) => {
                  setDraft({ ...draft, visibility: value as Visibility });
                }}
              />
            )}
          </FormField>
          <FormField label="Work type">
            {(control) => (
              <Select
                {...control}
                options={WORK_TYPE_OPTIONS}
                value={draft.workType}
                disabled={!canEdit}
                onValueChange={(value) => {
                  setDraft({ ...draft, workType: value as WorkType });
                }}
              />
            )}
          </FormField>
          <FormField label="Viewing behavior" description="How viewers page through the files">
            {(control) => (
              <Select
                {...control}
                options={BEHAVIOR_OPTIONS.map((o) => (o.value === '' ? { ...o, value: NONE } : o))}
                value={draft.behavior ?? NONE}
                disabled={!canEdit}
                onValueChange={(value) => {
                  setDraft({ ...draft, behavior: value === NONE ? null : (value as WorkBehavior) });
                }}
              />
            )}
          </FormField>
          <div className="flex items-start justify-between gap-4 @lg:col-span-2">
            <div className="grid gap-0.5">
              <span id={`${publishedId}-label`} className="text-sm font-medium text-foreground">
                Published
              </span>
              <p id={`${publishedId}-hint`} className="text-[13px] text-muted-foreground">
                Published works with Public visibility appear in the public API.
              </p>
            </div>
            <Switch
              aria-labelledby={`${publishedId}-label`}
              aria-describedby={`${publishedId}-hint`}
              checked={draft.published}
              disabled={!canEdit}
              onCheckedChange={(published) => {
                setDraft({ ...draft, published });
              }}
              className="mt-0.5"
            />
          </div>
        </div>
      </div>
    </FormSection>
  );

  return (
    <form
      ref={formRef}
      noValidate
      aria-label="About this work"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="grid gap-6 lg:grid-cols-[170px_minmax(0,1fr)] xl:grid-cols-[170px_minmax(0,1fr)_240px]">
        <SectionIndex
          className="sticky top-17 hidden self-start lg:grid"
          entries={[
            {
              id: WORK_SECTION,
              title: 'Work',
              problems: canEdit && accessionError !== undefined ? 1 : 0,
            },
            ...(profile.data ? profileSections(profile.data, draft.mods, modsErrors) : []),
          ]}
          onSelect={(id) => {
            setOpen([id], true);
          }}
        />
        <div className="grid min-w-0 grid-cols-1 content-start gap-5">
          {!canEdit && (
            <Alert variant="info">
              <InfoIcon aria-hidden="true" />
              <AlertTitle>Read only</AlertTitle>
              <AlertDescription>
                You can view this work; editing needs the editor role.
              </AlertDescription>
            </Alert>
          )}
          {stale && (
            <ProblemAlert
              error={update.error}
              header="This work changed"
              onRetry={() => {
                update.reset();
                onReload();
              }}
            />
          )}
          {showGeneric && <ProblemAlert error={update.error} header="Saving failed" />}
          {workSection}
          {profile.isPending ? (
            <div role="status" aria-label="Loading the MODS profile" className="grid gap-5">
              <Skeleton className="h-40 rounded-xl" />
              <Skeleton className="h-64 rounded-xl" />
            </div>
          ) : profile.isError ? (
            <ProblemAlert error={profile.error} header="The MODS profile did not load" />
          ) : (
            <ProfileForm
              schema={profile.data}
              value={draft.mods}
              errors={modsErrors}
              readOnly={!canEdit}
              expanded={expanded}
              onExpandedChange={(id, open) => {
                setOpen([id], open);
              }}
              onChange={(mods) => {
                setDraft({ ...draft, mods });
              }}
            />
          )}
        </div>
        <div className="sticky top-17 hidden self-start xl:block">
          <WorkRecordCard work={work} />
        </div>
      </div>
      {canEdit && (
        <SaveBar
          status={status}
          dirty={dirty}
          tone={fixing ? 'error' : 'default'}
          actions={
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={!dirty || update.isPending}
                onClick={() => {
                  setDraft(draftOf(work));
                  setAttempted(false);
                  update.reset();
                }}
              >
                Discard changes
              </Button>
              <Button
                type="submit"
                disabled={!dirty || update.isPending}
                aria-busy={update.isPending || undefined}
              >
                {update.isPending ? (
                  <Loader2Icon aria-hidden="true" className="animate-spin" />
                ) : (
                  <SaveIcon aria-hidden="true" />
                )}
                Save
              </Button>
            </>
          }
        />
      )}
    </form>
  );
}
