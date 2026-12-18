import { useEffect, useId, useState } from 'react';
import type { ListedFacet } from '../../api/client.js';
import { useFacetValues, type SearchFilters } from '../../api/queries.js';
import { hasValue } from './state.js';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/**
 * The "more" dialog of a facet (S3, ADR 0054): every value of the facet for the current search
 * (`GET /search/facets/{facet}`, counted as the panel counts), most frequent first or A to Z,
 * with a box that keeps the values with words beginning as typed, 50 at a time. Checking a value
 * applies it at once, as in the panel; the dialog stays open.
 */

/** Milliseconds of quiet in the filter box before the list is asked for again. */
export const FILTER_SETTLE_MS = 250;

/** The facet's values in a sentence: "subjects", "places". */
export const FACET_PLURALS: Readonly<Record<ListedFacet, string>> = {
  subject: 'subjects',
  place: 'places',
  name: 'names',
  genre: 'genres',
};

export function FacetDialog(props: {
  facet: ListedFacet;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The search whose matches the values are counted over. */
  search: { readonly q: string; readonly filters: SearchFilters };
  selected: readonly string[];
  onToggle: (value: string, on: boolean) => void;
}) {
  const plural = FACET_PLURALS[props.facet];
  const [typed, setTyped] = useState('');
  const [prefix, setPrefix] = useState('');
  const [sort, setSort] = useState<'count' | 'alpha'>('count');
  const filterId = useId();
  const statusId = useId();
  useEffect(() => {
    const timer = setTimeout(() => {
      setPrefix(typed.trim());
    }, FILTER_SETTLE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [typed]);
  const values = useFacetValues(
    { facet: props.facet, q: props.search.q, filters: props.search.filters, prefix, sort },
    { enabled: props.open },
  );
  const pages = values.data?.pages;
  const items = pages?.flatMap((page) => page.values) ?? [];
  const total = pages?.[0]?.total;
  const status =
    total === undefined
      ? values.isError
        ? `The ${plural} could not be loaded.`
        : `Loading ${plural}…`
      : total === 0
        ? prefix !== ''
          ? `No ${plural} with words beginning “${prefix}”.`
          : `No ${plural} for these results.`
        : items.length < total
          ? `${items.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${plural}`
          : `${total.toLocaleString('en-US')} ${total === 1 ? props.facet : plural}`;

  const sortButton = (value: 'count' | 'alpha', label: string) => (
    <button
      type="button"
      aria-pressed={sort === value}
      onClick={() => {
        setSort(value);
      }}
      className={cn(
        'rounded-md px-2.5 py-1 text-[13px] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
        sort === value
          ? 'bg-card font-medium text-foreground shadow-xs'
          : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {label}
    </button>
  );

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="flex max-h-[min(40rem,calc(100dvh-2rem))] flex-col sm:max-w-md">
        <DialogHeader>
          <DialogTitle>All {plural}</DialogTitle>
          <DialogDescription>
            For these results, with the number of works each would leave.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={filterId} className="sr-only">
            Filter {plural}
          </label>
          <Input
            id={filterId}
            type="search"
            value={typed}
            placeholder={`Filter ${plural}`}
            autoComplete="off"
            aria-describedby={statusId}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
            className="min-w-0 flex-1"
          />
          <div
            role="group"
            aria-label="Sort"
            className="inline-flex h-9 items-center rounded-lg bg-secondary p-0.5 ring-1 ring-border"
          >
            {sortButton('count', 'Most works')}
            {sortButton('alpha', 'A–Z')}
          </div>
        </div>
        <p id={statusId} role="status" className="text-[13px] text-muted-foreground">
          {status}
        </p>
        <div
          role="group"
          aria-label={`All ${plural}`}
          aria-busy={values.isFetching || undefined}
          className={cn(
            // A fixed height, so the dialog does not jump as the filter narrows the list.
            '-mx-1 grid h-[min(22rem,calc(100dvh-16rem))] content-start overflow-y-auto px-1 transition-opacity',
            values.isPlaceholderData && 'opacity-60',
          )}
        >
          {total === undefined && !values.isError
            ? [0, 1, 2, 3].map((key) => <Skeleton key={key} className="my-1.5 h-4 w-3/4" />)
            : items.map((value) => {
                const checked = hasValue(props.selected, value.value);
                const works = `${value.count.toLocaleString('en-US')} ${value.count === 1 ? 'work' : 'works'}`;
                return (
                  <label
                    key={value.value}
                    className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md py-1 text-sm"
                  >
                    <Checkbox
                      aria-label={`${value.label} (${works})`}
                      checked={checked}
                      onCheckedChange={(on) => {
                        props.onToggle(value.value, on);
                      }}
                    />
                    <span
                      className={cn('min-w-0 flex-1 truncate', checked && 'font-medium')}
                      title={value.label}
                    >
                      {value.label}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {value.count.toLocaleString('en-US')}
                    </span>
                  </label>
                );
              })}
          {values.isError && (
            <Button
              variant="outline"
              size="sm"
              className="justify-self-start"
              onClick={() => {
                void values.refetch();
              }}
            >
              Try again
            </Button>
          )}
        </div>
        {values.hasNextPage && (
          <Button
            variant="outline"
            disabled={values.isFetchingNextPage}
            onClick={() => {
              void values.fetchNextPage();
            }}
          >
            {values.isFetchingNextPage ? 'Loading…' : `Show more ${plural}`}
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
