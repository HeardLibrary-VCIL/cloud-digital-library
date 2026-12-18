import { CircleAlertIcon } from 'lucide-react';
import { Fragment, useId, useMemo, type ReactNode } from 'react';
import {
  Combobox as ComboboxRoot,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import {
  Select as SelectRoot,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

/**
 * Form building blocks for every screen: <FormField> lays out a label, the control, a hint and
 * an error and wires them together (ids, `aria-describedby`, `aria-invalid`); the controls
 * below take those props. Labels stay the controls' accessible names, so tests can keep using
 * `getByLabelText` / `getByRole(..., { name })`.
 *
 * ```tsx
 * <FormField label="Title" required error={errors.title}>
 *   {(control) => <Input {...control} value={title} onChange={(e) => setTitle(e.target.value)} />}
 * </FormField>
 * ```
 */

export { Input, Textarea };

/** What <FormField> hands its control. */
export interface ControlProps {
  readonly id: string;
  /** Id of the <label>, for controls that are not native inputs (Select, Combobox). */
  readonly 'aria-labelledby': string;
  readonly 'aria-describedby'?: string;
  readonly 'aria-invalid'?: true;
  readonly required?: true;
}

export function FormField({
  label,
  description,
  error,
  required = false,
  optional = false,
  className,
  children,
}: {
  readonly label: ReactNode;
  /** A hint under the control; replaced by `error` while there is one. */
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly required?: boolean;
  /** Shows "(optional)" after the label, for forms where most fields are required. */
  readonly optional?: boolean;
  readonly className?: string;
  readonly children: (control: ControlProps) => ReactNode;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  const hasError = error !== undefined && error !== null && error !== false && error !== '';
  const hasHint = hasError || description !== undefined;
  return (
    <div data-slot="form-field" className={cn('grid content-start gap-1.5', className)}>
      <label id={labelId} htmlFor={id} className="text-sm font-medium text-foreground">
        {label}
        {required && (
          <span aria-hidden="true" className="text-destructive">
            {' '}
            *
          </span>
        )}
        {optional && (
          <>
            {' '}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </>
        )}
      </label>
      {children({
        id,
        'aria-labelledby': labelId,
        ...(hasHint ? { 'aria-describedby': hintId } : {}),
        ...(hasError ? { 'aria-invalid': true as const } : {}),
        ...(required ? { required: true as const } : {}),
      })}
      {hasError ? (
        <p id={hintId} className="flex items-start gap-1.5 text-[13px] text-destructive">
          <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      ) : (
        description !== undefined && (
          <p id={hintId} className="text-[13px] text-muted-foreground">
            {description}
          </p>
        )
      )}
    </div>
  );
}

/** A choice in a <Select> or <Combobox>; options with a `group` are listed under its heading. */
export interface Option {
  readonly value: string;
  readonly label: string;
  /** A second line in the list (e.g. "Staff only"), or a code shown on the right. */
  readonly description?: string;
  readonly group?: string;
}

interface OptionGroup {
  readonly value: string;
  readonly items: readonly Option[];
}

function groupsOf(options: readonly Option[]): OptionGroup[] | undefined {
  if (!options.some((o) => o.group !== undefined)) return undefined;
  const groups = new Map<string, Option[]>();
  for (const option of options) {
    const key = option.group ?? '';
    groups.set(key, [...(groups.get(key) ?? []), option]);
  }
  return [...groups].map(([value, items]) => ({ value, items }));
}

type ControlAria = Partial<ControlProps>;

/** A single choice from a short, fixed list (no typing): visibility, work type, role. */
export function Select({
  options,
  value,
  onValueChange,
  placeholder = 'Choose…',
  disabled = false,
  className,
  ...aria
}: {
  readonly options: readonly Option[];
  readonly value: string | null;
  readonly onValueChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly className?: string;
} & ControlAria) {
  const groups = groupsOf(options);
  const item = (option: Option) => (
    <SelectItem key={option.value} value={option.value}>
      <span className="grid">
        <span>{option.label}</span>
        {option.description !== undefined && (
          <span className="text-xs text-muted-foreground">{option.description}</span>
        )}
      </span>
    </SelectItem>
  );
  return (
    <SelectRoot
      items={options.map((o) => ({ value: o.value, label: o.label }))}
      value={value}
      disabled={disabled}
      {...(aria.required === true ? { required: true } : {})}
      onValueChange={(next) => {
        if (typeof next === 'string') onValueChange(next);
      }}
    >
      <SelectTrigger
        id={aria.id}
        aria-labelledby={aria['aria-labelledby']}
        aria-describedby={aria['aria-describedby']}
        aria-invalid={aria['aria-invalid']}
        className={cn('w-full', className)}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {groups === undefined
          ? options.map(item)
          : groups.map((group) => (
              <SelectGroup key={group.value}>
                {group.value !== '' && <SelectLabel>{group.value}</SelectLabel>}
                {group.items.map(item)}
              </SelectGroup>
            ))}
      </SelectContent>
    </SelectRoot>
  );
}

function OptionRow({ option }: { option: Option }) {
  return (
    <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
      <span className="truncate">{option.label}</span>
      {option.description !== undefined && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground">
          {option.description}
        </span>
      )}
    </span>
  );
}

function OptionList({ groups }: { groups: OptionGroup[] | undefined }) {
  if (groups === undefined) {
    return (
      <ComboboxList>
        {(option: Option) => (
          <ComboboxItem key={option.value} value={option}>
            <OptionRow option={option} />
          </ComboboxItem>
        )}
      </ComboboxList>
    );
  }
  return (
    <ComboboxList>
      {(group: OptionGroup) => (
        <ComboboxGroup key={group.value} items={group.items}>
          {group.value !== '' && <ComboboxLabel>{group.value}</ComboboxLabel>}
          <ComboboxCollection>
            {(option: Option) => (
              <ComboboxItem key={option.value} value={option}>
                <OptionRow option={option} />
              </ComboboxItem>
            )}
          </ComboboxCollection>
        </ComboboxGroup>
      )}
    </ComboboxList>
  );
}

interface ComboboxCommon {
  readonly options: readonly Option[];
  readonly placeholder?: string;
  /** Shown when nothing matches what was typed. */
  readonly emptyText?: string;
  readonly disabled?: boolean;
  /**
   * Called as the user types. With it, `options` are taken to be the server's matches for the
   * text (no client-side filtering), for search-to-add pickers.
   */
  readonly onInputValueChange?: (text: string) => void;
  readonly className?: string;
}

const sameOption = (a: Option, b: Option) => a.value === b.value;
const optionLabel = (o: Option) => o.label;

/** A single choice from a long list, filtered by typing (relator codes, collections). */
export function Combobox({
  options,
  value,
  onValueChange,
  placeholder,
  emptyText = 'No matches.',
  disabled = false,
  onInputValueChange,
  className,
  ...aria
}: ComboboxCommon & {
  readonly value: Option | null;
  readonly onValueChange: (value: Option | null) => void;
} & ControlAria) {
  const groups = useMemo(() => groupsOf(options), [options]);
  return (
    <ComboboxRoot<Option>
      items={groups ?? options}
      value={value}
      onValueChange={onValueChange}
      isItemEqualToValue={sameOption}
      itemToStringLabel={optionLabel}
      disabled={disabled}
      {...(onInputValueChange !== undefined
        ? {
            filter: null,
            onInputValueChange: (text: string) => {
              onInputValueChange(text);
            },
          }
        : {})}
    >
      <ComboboxInput
        id={aria.id}
        aria-describedby={aria['aria-describedby']}
        aria-invalid={aria['aria-invalid']}
        placeholder={placeholder}
        disabled={disabled}
        showClear={value !== null}
        className={cn('w-full', className)}
      />
      <ComboboxContent>
        <ComboboxEmpty>{emptyText}</ComboboxEmpty>
        <OptionList groups={groups} />
      </ComboboxContent>
    </ComboboxRoot>
  );
}

/** Several choices shown as removable chips (MODS genres, languages, subjects). */
export function MultiCombobox({
  options,
  value,
  onValueChange,
  placeholder,
  emptyText = 'No matches.',
  disabled = false,
  onInputValueChange,
  className,
  ...aria
}: ComboboxCommon & {
  readonly value: readonly Option[];
  readonly onValueChange: (value: Option[]) => void;
} & ControlAria) {
  const groups = useMemo(() => groupsOf(options), [options]);
  const anchor = useComboboxAnchor();
  return (
    <ComboboxRoot<Option, true>
      multiple
      items={groups ?? options}
      value={[...value]}
      onValueChange={onValueChange}
      isItemEqualToValue={sameOption}
      itemToStringLabel={optionLabel}
      disabled={disabled}
      {...(onInputValueChange !== undefined
        ? {
            filter: null,
            onInputValueChange: (text: string) => {
              onInputValueChange(text);
            },
          }
        : {})}
    >
      <ComboboxChips ref={anchor} className={cn('w-full', className)}>
        <ComboboxValue>
          {(selected: Option[]) => (
            <Fragment>
              {selected.map((option) => (
                <ComboboxChip key={option.value} removeLabel={`Remove ${option.label}`}>
                  {option.label}
                </ComboboxChip>
              ))}
              <ComboboxChipsInput
                id={aria.id}
                aria-describedby={aria['aria-describedby']}
                aria-invalid={aria['aria-invalid']}
                placeholder={selected.length > 0 ? '' : placeholder}
                disabled={disabled}
              />
            </Fragment>
          )}
        </ComboboxValue>
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxEmpty>{emptyText}</ComboboxEmpty>
        <OptionList groups={groups} />
      </ComboboxContent>
    </ComboboxRoot>
  );
}
