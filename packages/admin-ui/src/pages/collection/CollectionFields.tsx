import { InfoIcon } from 'lucide-react';
import { useId } from 'react';
import {
  ApiError,
  validationErrors,
  type Collection,
  type CollectionCreate,
  type CollectionPatch,
  type Visibility,
} from '../../api/client.js';
import { FormField, Input, Select, Textarea } from '../../components/form.js';
import { VISIBILITY_OPTIONS } from '../../components/labels.js';
import { SectionCard } from '../../components/SectionCard.js';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';

/** The collection form's state, its checks and what it sends; shared by create and edit. */

export interface Draft {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly visibility: Visibility;
  readonly published: boolean;
  readonly featured: boolean;
}

export const EMPTY: Draft = {
  slug: '',
  title: '',
  description: '',
  visibility: 'private',
  published: false,
  featured: false,
};

export function draftOf(c: Collection): Draft {
  return {
    slug: c.slug,
    title: c.title,
    description: c.description ?? '',
    visibility: c.visibility,
    published: c.published,
    featured: c.featured,
  };
}

/** Lowercase words joined by hyphens, as the API requires for slugs. */
export function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/, '');
}

export function createOf(draft: Draft): CollectionCreate {
  return {
    slug: draft.slug,
    title: draft.title.trim(),
    ...(draft.description.trim() !== '' ? { description: draft.description } : {}),
    visibility: draft.visibility,
    published: draft.published,
    featured: draft.featured,
  };
}

export function patchOf(saved: Collection, draft: Draft): CollectionPatch {
  const description = draft.description.trim() === '' ? null : draft.description;
  return {
    ...(draft.slug !== saved.slug ? { slug: draft.slug } : {}),
    ...(draft.title.trim() !== saved.title ? { title: draft.title.trim() } : {}),
    ...(description !== saved.description ? { description } : {}),
    ...(draft.visibility !== saved.visibility ? { visibility: draft.visibility } : {}),
    ...(draft.published !== saved.published ? { published: draft.published } : {}),
    ...(draft.featured !== saved.featured ? { featured: draft.featured } : {}),
  };
}

const FIELD_LABELS: Record<keyof CollectionPatch, string> = {
  slug: 'Slug',
  title: 'Title',
  description: 'Description',
  visibility: 'Visibility',
  published: 'Published',
  featured: 'Featured',
  representativeWorkId: 'Representative work',
};

/** The labels of the fields a patch changes, in form order, for the save bar. */
export function changedFields(patch: CollectionPatch): string[] {
  return (Object.keys(FIELD_LABELS) as (keyof CollectionPatch)[])
    .filter((key) => key in patch)
    .map((key) => FIELD_LABELS[key]);
}

function localErrors(draft: Draft): Map<string, string> {
  const errors = new Map<string, string>();
  if (draft.title.trim() === '') errors.set('/title', 'Enter the title.');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(draft.slug)) {
    errors.set('/slug', 'Use lowercase letters and digits, words joined by single hyphens.');
  }
  return errors;
}

export function hasLocalErrors(draft: Draft): boolean {
  return localErrors(draft).size > 0;
}

/** Field errors keyed by JSON pointer: ours once a save was tried, then the server's. */
export function mergedErrors(
  draft: Draft,
  attempted: boolean,
  error: unknown,
): Map<string, string> {
  const errors = attempted ? localErrors(draft) : new Map<string, string>();
  for (const [pointer, message] of validationErrors(error)) errors.set(pointer, message);
  if (error instanceof ApiError && error.status === 409) {
    errors.set('/slug', 'Another collection already uses this slug.');
  }
  return errors;
}

const VISIBILITY_CHOICES = VISIBILITY_OPTIONS.map((o) => ({
  value: o.value,
  label: `${o.label} — ${o.description.toLowerCase()}`,
}));

/**
 * Published decides whether the public API lists a collection, visibility who may see it: a
 * published collection that is not public is easy to mistake for a public one.
 */
function PublishingHint({ draft }: { draft: Draft }) {
  if (!draft.published || draft.visibility === 'public') return null;
  const which = draft.visibility === 'private' ? 'private' : 'institution-only';
  return (
    <Alert variant="info" role="status">
      <InfoIcon aria-hidden="true" />
      <AlertTitle>Publishing a {which} collection</AlertTitle>
      <AlertDescription>
        Published collections still need Public visibility to appear publicly. Change Visibility to
        Public, or leave it {draft.visibility === 'private' ? 'private' : 'as it is'} while it is a
        draft.
      </AlertDescription>
    </Alert>
  );
}

function Toggle(props: {
  label: string;
  description: string;
  checked: boolean;
  readOnly: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4 text-sm md:pt-6">
      <span className="grid">
        <span id={`${id}-label`} className="font-medium text-foreground">
          {props.label}
        </span>
        <span id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {props.description}
        </span>
      </span>
      <Switch
        className="mt-0.5"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        checked={props.checked}
        disabled={props.readOnly}
        onCheckedChange={props.onCheckedChange}
      />
    </div>
  );
}

/**
 * Title, slug, description, visibility and the two flags, in a "Details" card. While
 * `autoSlug`, typing a title also fills in the slug.
 */
export function CollectionFields(props: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  errors: Map<string, string>;
  readOnly: boolean;
  autoSlug: boolean;
}) {
  const { draft, onChange, errors, readOnly } = props;
  return (
    <>
      <PublishingHint draft={draft} />
      <SectionCard title="Details">
        <div className="grid gap-5">
          <div className="grid gap-5 md:grid-cols-2">
            <FormField label="Title" required={!readOnly} error={errors.get('/title')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.title}
                  readOnly={readOnly}
                  onChange={(event) => {
                    onChange({
                      ...draft,
                      title: event.target.value,
                      ...(props.autoSlug ? { slug: slugify(event.target.value) } : {}),
                    });
                  }}
                />
              )}
            </FormField>
            <FormField
              label="Slug"
              description="Lowercase words joined by hyphens; used in public URLs"
              error={errors.get('/slug')}
            >
              {(control) => (
                <Input
                  {...control}
                  value={draft.slug}
                  readOnly={readOnly}
                  spellCheck={false}
                  className="font-mono text-[13px]"
                  onChange={(event) => {
                    onChange({ ...draft, slug: event.target.value });
                  }}
                />
              )}
            </FormField>
          </div>
          <FormField label="Description" optional error={errors.get('/description')}>
            {(control) => (
              <Textarea
                {...control}
                value={draft.description}
                readOnly={readOnly}
                className="min-h-20"
                onChange={(event) => {
                  onChange({ ...draft, description: event.target.value });
                }}
              />
            )}
          </FormField>
          <div className="grid gap-5 md:grid-cols-3 md:gap-8">
            <FormField label="Visibility">
              {(control) => (
                <Select
                  {...control}
                  options={VISIBILITY_CHOICES}
                  value={draft.visibility}
                  disabled={readOnly}
                  onValueChange={(value) => {
                    onChange({ ...draft, visibility: value as Visibility });
                  }}
                />
              )}
            </FormField>
            <Toggle
              label="Published"
              description="Show in the public API"
              checked={draft.published}
              readOnly={readOnly}
              onCheckedChange={(published) => {
                onChange({ ...draft, published });
              }}
            />
            <Toggle
              label="Featured"
              description="Show on the home page"
              checked={draft.featured}
              readOnly={readOnly}
              onCheckedChange={(featured) => {
                onChange({ ...draft, featured });
              }}
            />
          </div>
        </div>
      </SectionCard>
    </>
  );
}
