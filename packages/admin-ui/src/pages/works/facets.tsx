import { useId } from 'react';
import type { Schemas, Visibility } from '../../api/client.js';
import type { WorkFacetFilters } from '../../api/queries.js';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/**
 * The works list's facet filters: their URL form (`?visibility=public&collection=<id>&…`) and the
 * Filters panel, which shows the counts `GET /works?facets=true` returns for the current matches.
 */

export type WorkFacets = Schemas['WorkFacets'];
type FacetValue = Schemas['WorkFacetValue'];
export type FacetKey = keyof WorkFacets;

const VISIBILITIES: readonly Visibility[] = ['public', 'institution', 'private'];
/** A decade facet value: `1890-1899`, or `-3650--3641` (3650–3641 BCE). */
const DECADE = /^(-?\d{1,4})-(-?\d{1,4})$/;

/** The facet filters in `params`; unknown values are ignored. */
export function facetFiltersOf(params: URLSearchParams): WorkFacetFilters {
  const visibility = params.get('visibility');
  const published = params.get('published');
  const year = params.get('year');
  const collection = [...new Set(params.getAll('collection'))].filter((v) => v !== '');
  const genre = [...new Set(params.getAll('genre'))].filter((v) => v !== '');
  return {
    ...(collection.length > 0 ? { collection } : {}),
    ...(genre.length > 0 ? { genre } : {}),
    ...(VISIBILITIES.includes(visibility as Visibility)
      ? { visibility: visibility as Visibility }
      : {}),
    ...(published === 'true' || published === 'false' ? { published: published === 'true' } : {}),
    ...(year !== null && DECADE.test(year) ? { year } : {}),
  };
}

/** `params` with its facet filters replaced by `filters`. */
export function withFacetFilters(
  params: URLSearchParams,
  filters: WorkFacetFilters,
): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of ['collection', 'genre', 'visibility', 'published', 'year']) next.delete(key);
  for (const id of filters.collection ?? []) next.append('collection', id);
  for (const genre of filters.genre ?? []) next.append('genre', genre);
  if (filters.visibility !== undefined) next.set('visibility', filters.visibility);
  if (filters.published !== undefined) next.set('published', String(filters.published));
  if (filters.year !== undefined) next.set('year', filters.year);
  return next;
}

/** The selected values of each facet, as the API's `value` strings. */
function selectedOf(filters: WorkFacetFilters): Record<FacetKey, readonly string[]> {
  return {
    visibility: filters.visibility !== undefined ? [filters.visibility] : [],
    published: filters.published !== undefined ? [String(filters.published)] : [],
    collection: filters.collection ?? [],
    genre: filters.genre ?? [],
    year: filters.year !== undefined ? [filters.year] : [],
  };
}

export function hasFacetFilters(filters: WorkFacetFilters): boolean {
  return Object.values(selectedOf(filters)).some((values) => values.length > 0);
}

/** `filters` with `value` of `facet` turned on or off; single-valued facets swap their value. */
function toggled(
  filters: WorkFacetFilters,
  facet: FacetKey,
  value: string,
  on: boolean,
): WorkFacetFilters {
  let next: unknown;
  if (facet === 'collection' || facet === 'genre') {
    const current = filters[facet] ?? [];
    const values = on ? [...current, value] : current.filter((v) => v !== value);
    next = values.length > 0 ? values : undefined;
  } else if (on) {
    next = facet === 'published' ? value === 'true' : value;
  }
  return Object.fromEntries(
    Object.entries({ ...filters, [facet]: next }).filter(([, v]) => v !== undefined),
  );
}

const GROUPS: readonly { key: FacetKey; title: string }[] = [
  { key: 'visibility', title: 'Visibility' },
  { key: 'published', title: 'Publishing' },
  { key: 'collection', title: 'Collection' },
  { key: 'genre', title: 'Genre' },
  { key: 'year', title: 'Date' },
];

const FIXED_LABELS: Readonly<Record<string, string>> = {
  public: 'Public',
  institution: 'Institution',
  private: 'Private',
  true: 'Published',
  false: 'Not published',
};

/** A label for a selected value the counts do not list (no matches, or past the top values). */
function fallbackLabel(facet: FacetKey, value: string, names: ReadonlyMap<string, string>) {
  if (facet === 'collection') return names.get(value) ?? 'Collection';
  if (facet === 'year') {
    const [, from, to] = DECADE.exec(value) ?? [];
    if (from === undefined || to === undefined) return value;
    return Number(to) < 0 ? `${String(-Number(from))}–${String(-Number(to))} BCE` : `${from}s`;
  }
  return FIXED_LABELS[value] ?? value;
}

/** The values a group lists: the counted ones, plus any selected value they leave out. */
function valuesOf(
  facet: FacetKey,
  facets: WorkFacets,
  selected: readonly string[],
  names: ReadonlyMap<string, string>,
): FacetValue[] {
  const counted = facets[facet];
  const missing = selected
    .filter((value) => !counted.some((v) => v.value === value))
    .map((value) => ({ value, label: fallbackLabel(facet, value, names), count: 0 }));
  return [...missing, ...counted];
}

/** Labels of the selected values, for "filtered by …". */
export function selectedLabels(
  filters: WorkFacetFilters,
  facets: WorkFacets | undefined,
  names: ReadonlyMap<string, string>,
): string[] {
  const selected = selectedOf(filters);
  return GROUPS.flatMap(({ key }) =>
    selected[key].map(
      (value) =>
        facets?.[key].find((v) => v.value === value)?.label ?? fallbackLabel(key, value, names),
    ),
  );
}

/**
 * The Filters panel: one group of checkboxes per facet with the number of matching works each
 * would leave. Visibility, publishing and date take one value (checking another swaps it);
 * collections and genres narrow to works with every value checked.
 */
export function FacetPanel(props: {
  facets: WorkFacets | undefined;
  filters: WorkFacetFilters;
  onChange: (filters: WorkFacetFilters) => void;
  /** Collection titles by id, for selected collections the counts do not list. */
  collectionNames: ReadonlyMap<string, string>;
  className?: string;
}) {
  const headingId = useId();
  const selected = selectedOf(props.filters);
  const active = hasFacetFilters(props.filters);
  const facets = props.facets;
  return (
    <section
      aria-labelledby={headingId}
      className={cn('grid min-w-0 content-start gap-5', props.className)}
    >
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm font-semibold">
          Filters
        </h2>
        {active && (
          <Button
            variant="ghost"
            size="sm"
            aria-label="Clear all filters"
            onClick={() => {
              props.onChange({});
            }}
          >
            Clear
          </Button>
        )}
      </div>
      {facets === undefined ? (
        <div className="grid gap-3" aria-hidden="true">
          {[0, 1, 2, 3].map((key) => (
            <Skeleton key={key} className="h-4 w-3/4" />
          ))}
        </div>
      ) : (
        GROUPS.map(({ key, title }) => {
          const values = valuesOf(key, facets, selected[key], props.collectionNames);
          if (values.length === 0) return null;
          return (
            <fieldset key={key} className="grid min-w-0 gap-1">
              <legend className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {title}
              </legend>
              {values.map((value) => {
                const checked = selected[key].includes(value.value);
                return (
                  <label
                    key={value.value}
                    className={cn(
                      'flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1 text-sm hover:bg-secondary',
                      value.count === 0 && !checked && 'text-muted-foreground',
                    )}
                  >
                    <Checkbox
                      aria-label={`${value.label} (${value.count.toLocaleString('en-US')} ${value.count === 1 ? 'work' : 'works'})`}
                      checked={checked}
                      onCheckedChange={(on) => {
                        props.onChange(toggled(props.filters, key, value.value, on));
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate" title={value.label}>
                      {value.label}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {value.count.toLocaleString('en-US')}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          );
        })
      )}
    </section>
  );
}
