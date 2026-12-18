import { ArrowDownIcon, ArrowUpIcon, CircleAlertIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { CodedTerm } from '../api/client.js';
import { useCodedTerms, type JsonSchema } from '../api/queries.js';
import {
  Combobox,
  FormField,
  Input,
  MultiCombobox,
  Select,
  Textarea,
  type ControlProps,
  type Option,
} from '../components/form.js';
import { FormSection } from '../components/FormSection.js';
import type { IndexEntry } from '../components/SectionIndex.js';
import {
  emptyOf,
  FIELD_HINTS,
  getAt,
  labelOf,
  moveAt,
  pointerOf,
  setAt,
  shapeOf,
  summaryOf,
  type FieldHint,
  type Json,
  type Path,
} from './form-model.js';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * The About form, rendered from the MODS profile's JSON Schema (`GET /profile`, ADR 0024). Each
 * top-level element is a `FormSection` that opens and closes and counts its errors; repeatable
 * elements are lists of items with add, remove and move controls; enumerations are selects;
 * coded-term fields pick from the API's vocabularies in a combobox (chips when repeatable).
 * The caller owns which sections are open, so a section index can open them too.
 */

export interface ProfileFormProps {
  readonly schema: JsonSchema;
  readonly value: Json;
  readonly onChange: (value: Json) => void;
  /** Errors keyed by JSON pointer into the record. */
  readonly errors: ReadonlyMap<string, string>;
  readonly readOnly?: boolean;
  /** Ids (`sectionId(key)`) of the open sections. */
  readonly expanded: ReadonlySet<string>;
  readonly onExpandedChange: (id: string, open: boolean) => void;
}

interface FieldProps {
  readonly schema: JsonSchema;
  readonly path: Path;
  readonly label: string;
  readonly required: boolean;
  readonly root: ProfileFormProps;
  /** A section's only field: its title already names it, so the label is for screen readers. */
  readonly hideLabel?: boolean;
}

/** The DOM id of the section of a top-level profile element. */
export function sectionId(key: string): string {
  return `section-${key}`;
}

function errorAt(root: ProfileFormProps, path: Path): string | undefined {
  return root.errors.get(pointerOf(path));
}

/** Errors at or below `path`, so closed sections can say they contain problems. */
function errorsBelow(errors: ReadonlyMap<string, string>, path: Path): number {
  const prefix = pointerOf(path);
  let count = 0;
  for (const pointer of errors.keys()) {
    if (pointer === prefix || pointer.startsWith(`${prefix}/`)) count += 1;
  }
  return count;
}

function hintOf(path: Path): FieldHint | undefined {
  return FIELD_HINTS[shapeOf(path)];
}

/** The sections of the form in order, for a `SectionIndex`. */
export function profileSections(
  schema: JsonSchema,
  value: Json,
  errors: ReadonlyMap<string, string>,
): IndexEntry[] {
  return Object.entries(schema.properties ?? {}).map(([key, child]) => {
    const current = getAt(value, [key]);
    return {
      id: sectionId(key),
      title: labelOf(child, key),
      ...(Array.isArray(current) ? { count: current.length } : {}),
      problems: errorsBelow(errors, [key]),
    };
  });
}

/** Sections open at first: the ones with content and the required ones. */
export function initiallyExpanded(schema: JsonSchema, value: Json): string[] {
  const required = new Set(schema.required ?? []);
  return Object.keys(schema.properties ?? {})
    .filter((key) => getAt(value, [key]) !== undefined || required.has(key))
    .map(sectionId);
}

/** Sections holding at least one of `errors` (pointers into the record). */
export function sectionsWithErrors(
  schema: JsonSchema,
  errors: ReadonlyMap<string, string>,
): string[] {
  return Object.keys(schema.properties ?? {})
    .filter((key) => errorsBelow(errors, [key]) > 0)
    .map(sectionId);
}

export function ProfileForm(props: ProfileFormProps) {
  const { schema, value } = props;
  const required = new Set(schema.required ?? []);
  return (
    <>
      {Object.entries(schema.properties ?? {}).map(([key, child]) => {
        const path = [key];
        const id = sectionId(key);
        const label = labelOf(child, key);
        const current = getAt(value, path);
        const objectList = child.type === 'array' && child.items?.type === 'object';
        const itemSchema = child.items ?? {};
        const open = props.expanded.has(id);
        return (
          <FormSection
            key={key}
            id={id}
            title={label}
            {...(Array.isArray(current) ? { count: current.length } : {})}
            problems={errorsBelow(props.errors, path)}
            description={child.description}
            open={open}
            onOpenChange={(next) => {
              props.onExpandedChange(id, next);
            }}
            {...(objectList && !props.readOnly
              ? {
                  actions: (
                    <AddButton
                      label={itemSchema.title ?? label}
                      onClick={() => {
                        const length = Array.isArray(current) ? current.length : 0;
                        props.onChange(setAt(value, [...path, length], emptyOf(itemSchema)));
                        if (!open) props.onExpandedChange(id, true);
                      }}
                    />
                  ),
                }
              : {})}
          >
            <Field
              schema={child}
              path={path}
              label={label}
              required={required.has(key)}
              root={props}
              hideLabel
            />
          </FormSection>
        );
      })}
    </>
  );
}

function Field(props: FieldProps) {
  const { schema } = props;
  if (schema.type === 'object') return <ObjectField {...props} />;
  if (schema.type === 'array') {
    return schema.items?.type === 'object' ? (
      <ObjectListField {...props} />
    ) : (
      <StringListField {...props} />
    );
  }
  return <StringField {...props} />;
}

/** Fields that take the whole row of an object's two-column grid. */
function isWide(schema: JsonSchema, path: Path): boolean {
  if (schema.type === 'object') return true;
  if (schema.type === 'array') {
    const items = schema.items ?? {};
    return (
      items.type === 'object' || items.enum !== undefined || hintOf([...path, 0]) !== undefined
    );
  }
  return hintOf(path)?.kind === 'textarea';
}

function ObjectField({ schema, path, root }: FieldProps) {
  const required = new Set(schema.required ?? []);
  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-x-4 gap-y-4 @lg:grid-cols-2">
        {Object.entries(schema.properties ?? {}).map(([key, child]) => {
          const childPath = [...path, key];
          return (
            <div key={key} className={cn('min-w-0', isWide(child, childPath) && '@lg:col-span-2')}>
              <Field
                schema={child}
                path={childPath}
                label={labelOf(child, key)}
                required={required.has(key)}
                root={root}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The visible label: "Title *", whose text (and accessible name) is "Title (required)", the
 * name the tests use. The asterisk is CSS-generated content, so it is not part of the text.
 */
function labelText(label: string, required: boolean, hidden = false): ReactNode {
  const text = required ? (
    <>
      {label} <span aria-hidden="true" className="text-destructive after:content-['*']" />
      <span className="sr-only">(required)</span>
    </>
  ) : (
    label
  );
  return hidden ? <span className="sr-only">{text}</span> : text;
}

function ErrorText({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-destructive">
      <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="justify-self-start"
      onClick={onClick}
    >
      <PlusIcon aria-hidden="true" />
      {`Add ${label.toLowerCase()}`}
    </Button>
  );
}

function IconAction(props: {
  readonly label: string;
  readonly icon: typeof PlusIcon;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
      className="text-muted-foreground hover:text-foreground"
    >
      <props.icon aria-hidden="true" />
    </Button>
  );
}

function ObjectListField({ schema, path, label, root, hideLabel = false }: FieldProps) {
  const headingId = useId();
  const items = getAt(root.value, path);
  const list = Array.isArray(items) ? items : [];
  const itemSchema = schema.items ?? {};
  const itemLabel = itemSchema.title ?? label;
  const error = errorAt(root, path);
  const update = (next: Json) => {
    root.onChange(next);
  };
  return (
    <div role="group" aria-labelledby={headingId} className="grid grid-cols-1 gap-3">
      <span
        id={headingId}
        className={hideLabel ? 'sr-only' : 'text-sm font-medium text-foreground'}
      >
        {label}
      </span>
      {list.map((item, index) => {
        const itemPath = [...path, index];
        const summary = summaryOf(item);
        const name = `${itemLabel} ${String(index + 1)}`;
        return (
          <div
            key={index}
            className="grid grid-cols-1 gap-4 rounded-lg border bg-background/60 p-4"
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">
                {name}
                {summary !== '' && (
                  <span className="font-normal text-muted-foreground"> · {summary}</span>
                )}
              </h3>
              {!root.readOnly && (
                <div className="flex shrink-0 gap-0.5">
                  <IconAction
                    label={`Move ${name} up`}
                    icon={ArrowUpIcon}
                    disabled={index === 0}
                    onClick={() => {
                      update(moveAt(root.value, path, index, -1));
                    }}
                  />
                  <IconAction
                    label={`Move ${name} down`}
                    icon={ArrowDownIcon}
                    disabled={index === list.length - 1}
                    onClick={() => {
                      update(moveAt(root.value, path, index, 1));
                    }}
                  />
                  <IconAction
                    label={`Remove ${name}`}
                    icon={Trash2Icon}
                    onClick={() => {
                      update(setAt(root.value, itemPath, undefined));
                    }}
                  />
                </div>
              )}
            </div>
            <ObjectField
              schema={itemSchema}
              path={itemPath}
              label={itemLabel}
              required={false}
              root={root}
            />
          </div>
        );
      })}
      {list.length === 0 && <p className="text-sm text-muted-foreground">None</p>}
      {error !== undefined && <ErrorText>{error}</ErrorText>}
      {/* A section's own list adds from the section header. */}
      {!root.readOnly && !hideLabel && (
        <AddButton
          label={itemLabel}
          onClick={() => {
            update(setAt(root.value, [...path, list.length], emptyOf(itemSchema)));
          }}
        />
      )}
    </div>
  );
}

function StringListField({ schema, path, label, required, root, hideLabel = false }: FieldProps) {
  const id = useId();
  const items = getAt(root.value, path);
  const list = (Array.isArray(items) ? items : []).map((item) =>
    typeof item === 'string' ? item : '',
  );
  const itemSchema = schema.items ?? {};
  const hint = hintOf([...path, 0]);
  const set = (next: string[]) => {
    root.onChange(setAt(root.value, path, next.length > 0 ? next : undefined));
  };

  if (itemSchema.enum !== undefined || hint?.kind === 'coded-term') {
    return (
      <FormField
        label={labelText(label, required, hideLabel)}
        description={hideLabel ? undefined : schema.description}
        error={errorAt(root, path) ?? firstItemError(root, path, list.length)}
      >
        {(control) =>
          hint?.kind === 'coded-term' ? (
            <CodedTermMultiCombobox
              control={control}
              schemes={hint.schemes}
              selected={list}
              placeholder={`Add ${(itemSchema.title ?? label).toLowerCase()}…`}
              disabled={root.readOnly === true}
              onChange={set}
            />
          ) : (
            <MultiCombobox
              {...control}
              options={(itemSchema.enum ?? []).map((v) => ({ value: v, label: v }))}
              value={list.map((v) => ({ value: v, label: v }))}
              placeholder={`Add ${(itemSchema.title ?? label).toLowerCase()}…`}
              disabled={root.readOnly === true}
              onValueChange={(next) => {
                set(next.map((o) => o.value));
              }}
            />
          )
        }
      </FormField>
    );
  }

  const textarea = hint?.kind === 'textarea';
  const listError = errorAt(root, path);
  const hintId = `${id}-hint`;
  const description = hideLabel ? undefined : schema.description;
  return (
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      {...(description !== undefined ? { 'aria-describedby': hintId } : {})}
      className="grid grid-cols-1 content-start gap-1.5"
    >
      <span id={`${id}-label`} className="text-sm font-medium text-foreground">
        {labelText(label, required, hideLabel)}
      </span>
      {list.map((item, index) => {
        const itemPath = [...path, index];
        const ariaLabel = `${label} ${String(index + 1)}`;
        const error = errorAt(root, itemPath);
        const errorId = `${id}-error-${String(index)}`;
        const control = {
          value: item,
          'aria-label': ariaLabel,
          readOnly: root.readOnly === true,
          ...(error !== undefined
            ? { 'aria-invalid': true as const, 'aria-describedby': errorId }
            : {}),
          onChange: (event: { target: { value: string } }) => {
            root.onChange(setAt(root.value, itemPath, event.target.value));
          },
        };
        return (
          <div key={index} className="grid grid-cols-1 gap-1">
            <div className="flex items-start gap-1.5">
              {textarea ? <Textarea {...control} rows={3} /> : <Input {...control} />}
              {!root.readOnly && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${ariaLabel}`}
                  title={`Remove ${ariaLabel}`}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    set(list.filter((_v, i) => i !== index));
                  }}
                >
                  <Trash2Icon aria-hidden="true" />
                </Button>
              )}
            </div>
            {error !== undefined && <ErrorText id={errorId}>{error}</ErrorText>}
          </div>
        );
      })}
      {list.length === 0 && root.readOnly && <p className="text-sm text-muted-foreground">None</p>}
      {listError !== undefined && <ErrorText>{listError}</ErrorText>}
      {!root.readOnly && (
        <AddButton
          label={itemSchema.title ?? label}
          onClick={() => {
            root.onChange(setAt(root.value, [...path, list.length], ''));
          }}
        />
      )}
      {description !== undefined && (
        <p id={hintId} className="text-[13px] text-muted-foreground">
          {description}
        </p>
      )}
    </div>
  );
}

function firstItemError(root: ProfileFormProps, path: Path, length: number): string | undefined {
  for (let index = 0; index < length; index += 1) {
    const error = errorAt(root, [...path, index]);
    if (error !== undefined) return `${String(index + 1)}: ${error}`;
  }
  return undefined;
}

/** The "(none)" choice of an optional select (an empty value would show the placeholder). */
export const NONE = '__none__';

/** EDTF dates read best in the monospaced face, like accession numbers. */
const MONO_FIELDS = new Set(['originInfo.dateCreated', 'originInfo.dateIssued']);

function StringField({ schema, path, label, required, root, hideLabel = false }: FieldProps) {
  const current = getAt(root.value, path);
  const value = typeof current === 'string' ? current : '';
  const error = errorAt(root, path);
  const hint = hintOf(path);
  const readOnly = root.readOnly === true;
  const set = (next: string) => {
    root.onChange(setAt(root.value, path, next === '' ? undefined : next));
  };
  const field = (control: (props: ControlProps) => ReactNode) => (
    <FormField
      label={labelText(label, required, hideLabel)}
      description={hideLabel ? undefined : schema.description}
      error={error}
    >
      {control}
    </FormField>
  );

  if (hint?.kind === 'coded-term') {
    return field((control) => (
      <CodedTermCombobox
        control={control}
        schemes={hint.schemes}
        value={value}
        disabled={readOnly}
        onChange={set}
      />
    ));
  }
  if (schema.enum !== undefined) {
    const options: Option[] = [
      ...(required ? [] : [{ value: NONE, label: '(none)' }]),
      ...schema.enum.map((v) => ({ value: v, label: v })),
    ];
    return field((control) => (
      <Select
        {...control}
        options={options}
        value={value !== '' ? value : required ? null : NONE}
        disabled={readOnly}
        onValueChange={(next) => {
          set(next === NONE ? '' : next);
        }}
      />
    ));
  }
  if (hint?.kind === 'textarea') {
    return field((control) => (
      <Textarea
        {...control}
        value={value}
        readOnly={readOnly}
        rows={4}
        onChange={(event) => {
          set(event.target.value);
        }}
      />
    ));
  }
  return field((control) => (
    <Input
      {...control}
      value={value}
      readOnly={readOnly}
      inputMode={schema.format === 'uri' ? 'url' : 'text'}
      className={cn(MONO_FIELDS.has(shapeOf(path)) && 'font-mono text-[13px]')}
      onChange={(event) => {
        set(event.target.value);
      }}
    />
  ));
}

function useTerms(schemes: readonly CodedTermScheme[]) {
  const first = useCodedTerms(schemes[0] ?? 'license');
  const second = useCodedTerms(schemes[1] ?? 'license', schemes.length > 1);
  const loading = first.isPending || (schemes.length > 1 && second.isPending);
  const groups: { scheme: string; terms: CodedTerm[] }[] = [
    { scheme: schemes[0] ?? '', terms: first.data ?? [] },
    ...(schemes.length > 1 ? [{ scheme: schemes[1] ?? '', terms: second.data ?? [] }] : []),
  ];
  const failed = first.isError || second.isError;
  const emptyText = loading
    ? 'Loading terms…'
    : failed
      ? 'The terms did not load. Reload the page to try again.'
      : 'No matches.';
  return { emptyText, groups };
}

type CodedTermScheme = Parameters<typeof useCodedTerms>[0];

const SCHEME_LABELS: Record<string, string> = {
  marc_relator: 'MARC relators',
  rights_statement: 'Rights statements',
  license: 'Creative Commons licenses',
};

/** One term (rights statement or license URI), grouped by vocabulary, with its code. */
function CodedTermCombobox(props: {
  readonly control: ControlProps;
  readonly schemes: readonly CodedTermScheme[];
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { emptyText, groups } = useTerms(props.schemes);
  const options: Option[] = groups.flatMap((group) =>
    group.terms
      .filter((term) => !term.deprecated || term.id === props.value)
      .map((term) => ({
        value: term.id,
        label: term.label,
        description: term.code,
        group: SCHEME_LABELS[group.scheme] ?? group.scheme,
      })),
  );
  const selected =
    props.value === ''
      ? null
      : (options.find((o) => o.value === props.value) ?? {
          value: props.value,
          label: props.value,
        });
  return (
    <Combobox
      {...props.control}
      options={options}
      value={selected}
      placeholder="Choose…"
      emptyText={emptyText}
      disabled={props.disabled}
      onValueChange={(next) => {
        props.onChange(next?.value ?? '');
      }}
    />
  );
}

/** Several terms (MARC relator codes) as chips: "Author (aut)". */
function CodedTermMultiCombobox(props: {
  readonly control: ControlProps;
  readonly schemes: readonly CodedTermScheme[];
  readonly selected: readonly string[];
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onChange: (codes: string[]) => void;
}) {
  const { emptyText, groups } = useTerms(props.schemes);
  const options: Option[] = groups.flatMap((group) =>
    group.terms
      .filter((term) => !term.deprecated || props.selected.includes(term.code))
      .map((term) => ({ value: term.code, label: `${term.label} (${term.code})` })),
  );
  return (
    <MultiCombobox
      {...props.control}
      options={options}
      value={props.selected.map(
        (code) => options.find((o) => o.value === code) ?? { value: code, label: code },
      )}
      placeholder={props.placeholder}
      emptyText={emptyText}
      disabled={props.disabled}
      onValueChange={(next) => {
        props.onChange(next.map((o) => o.value));
      }}
    />
  );
}
