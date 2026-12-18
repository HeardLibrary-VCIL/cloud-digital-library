import { useState, type ReactNode } from 'react';
import { useAllCollections } from '../api/queries.js';
import { Combobox, FormField, type Option } from './form.js';

/**
 * A collection chosen by typing part of its title or slug (the bulk add and the batch approval
 * options). `value` is the chosen collection, or null.
 */
export function CollectionPicker({
  label,
  description,
  value,
  onChange,
  className,
}: {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly value: Option | null;
  readonly onChange: (value: Option | null) => void;
  readonly className?: string;
}) {
  const all = useAllCollections();
  const [query, setQuery] = useState('');
  const options: Option[] = (all.data ?? []).map((c) => ({
    value: c.id,
    label: c.title,
    description: c.slug,
  }));
  // Filtered here, so that typing over a choice also drops it (see the work's Collections tab).
  const needle = value !== null && query === value.label ? '' : query.trim().toLowerCase();
  const matches = options.filter(
    (o) => o.label.toLowerCase().includes(needle) || (o.description ?? '').includes(needle),
  );
  return (
    <FormField
      label={label}
      {...(description !== undefined ? { description } : {})}
      {...(className !== undefined ? { className } : {})}
      {...(all.isError ? { error: 'The collections could not be loaded.' } : {})}
    >
      {(control) => (
        <Combobox
          {...control}
          options={matches}
          value={value}
          onValueChange={onChange}
          onInputValueChange={(text) => {
            setQuery(text);
            if (value !== null && text !== value.label) onChange(null);
          }}
          placeholder={all.isPending ? 'Loading collections…' : 'Choose a collection'}
          emptyText={all.isPending ? 'Loading collections…' : 'No collections.'}
        />
      )}
    </FormField>
  );
}
