import { SearchIcon, XIcon } from 'lucide-react';
import { useEffect, useId, useState, type KeyboardEvent, type Ref, type SubmitEvent } from 'react';
import type { Suggestion } from '../api/client.js';
import { useSuggestions } from '../api/queries.js';
import { suggestionDetail } from '../lib/suggestions.js';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const SIZES = {
  sm: { box: 'h-9 px-3 text-sm', icon: 'size-4' },
  default: { box: 'h-10 px-3 text-sm', icon: 'size-4' },
  lg: { box: 'h-13 pr-1.5 pl-4 text-base', icon: 'size-5' },
} as const;

/** How long typing pauses before the box asks for suggestions. */
export const TYPING_PAUSE_MS = 350;

/**
 * The search field of the header, the home page's hero, the search page and the "not found"
 * page: a `search` landmark (named by `landmark` when a page has more than one) around a
 * labelled search input. Enter or the button calls `onSearch` with the trimmed text; search
 * matches whole words, so nothing is searched while typing (S4, ADR 0053). With `onSuggestion`
 * the input is an ARIA combobox (the APG's list autocomplete): a moment after typing pauses it
 * lists headings of public works that start with the words typed (`GET /suggest`); Down and Up
 * move through them, Enter or a click chooses one (`onSuggestion`), Escape closes the list, and
 * Enter with none chosen searches. `value` follows the URL's `q` when it changes.
 */
export function SearchBox({
  value = '',
  onSearch,
  onSuggestion,
  size = 'default',
  label = 'Search the collections',
  landmark,
  button = false,
  shortcut,
  autoFocus = false,
  inputRef,
  className,
}: {
  readonly value?: string;
  readonly onSearch: (q: string) => void;
  /** Suggests headings while typing and is called with the one chosen. */
  readonly onSuggestion?: ((suggestion: Suggestion) => void) | undefined;
  readonly size?: keyof typeof SIZES;
  /** The input's accessible name, also shown as its placeholder. */
  readonly label?: string;
  /** The landmark's name, e.g. "Site" for the header's box. */
  readonly landmark?: string;
  /** Shows a primary "Search" button inside the box (hero, not found). */
  readonly button?: boolean;
  /** A key hint shown while the box is empty (the header's `/`). */
  readonly shortcut?: string;
  readonly autoFocus?: boolean;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly className?: string;
}) {
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (value !== shown) {
    setShown(value);
    setText(value);
  }
  const sizing = SIZES[size];
  const listId = useId();
  const optionId = (index: number) => `${listId}-${String(index)}`;

  const suggesting = onSuggestion !== undefined;
  // `open`: the visitor has typed since the box last searched, chose, or closed the list.
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [active, setActive] = useState(-1);
  useEffect(() => {
    if (!suggesting || !open) return;
    const timer = setTimeout(() => {
      setTyped(text.trim());
    }, TYPING_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [text, open, suggesting]);
  const suggestions = useSuggestions(typed, { enabled: suggesting && open });
  const items =
    suggesting && open && typed !== '' && text.trim() !== '' ? (suggestions.data ?? []) : [];
  const expanded = items.length > 0;
  const current = active >= 0 && active < items.length ? active : -1;

  function close() {
    setOpen(false);
    setTyped('');
    setActive(-1);
  }

  function choose(suggestion: Suggestion) {
    close();
    setText('');
    onSuggestion?.(suggestion);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = text.trim();
    setText(q);
    close();
    onSearch(q);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    switch (event.key) {
      case 'ArrowDown':
        if (!suggesting) return;
        event.preventDefault();
        if (!open) setOpen(true);
        if (items.length > 0) setActive((current + 1) % items.length);
        return;
      case 'ArrowUp':
        if (!expanded) return;
        event.preventDefault();
        setActive(current <= 0 ? items.length - 1 : current - 1);
        return;
      case 'Enter': {
        const chosen = items[current];
        if (chosen === undefined) return;
        event.preventDefault();
        choose(chosen);
        return;
      }
      case 'Escape':
        // The first Escape closes the list; with it closed, the browser clears the field.
        if (!expanded) return;
        event.preventDefault();
        close();
        return;
      case 'Tab':
        close();
        return;
    }
  }

  return (
    <form
      role="search"
      aria-label={landmark}
      onSubmit={submit}
      className={cn(
        'relative flex items-center gap-2.5 rounded-lg border border-input bg-card shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/20',
        sizing.box,
        className,
      )}
    >
      <SearchIcon
        aria-hidden="true"
        className={cn('shrink-0 text-muted-foreground', sizing.icon)}
      />
      <input
        ref={inputRef}
        type="search"
        name="q"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setActive(-1);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        enterKeyHint="search"
        autoFocus={autoFocus}
        {...(suggesting
          ? {
              role: 'combobox',
              'aria-autocomplete': 'list' as const,
              'aria-expanded': expanded,
              'aria-controls': listId,
              'aria-activedescendant': current >= 0 ? optionId(current) : undefined,
            }
          : {})}
        className="h-full min-w-0 flex-1 bg-transparent text-foreground outline-none [&::-webkit-search-cancel-button]:appearance-none"
      />
      {text !== '' && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            setText('');
            close();
          }}
          className="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <XIcon aria-hidden="true" className="size-4" />
        </button>
      )}
      {text === '' && shortcut !== undefined && (
        <kbd
          aria-hidden="true"
          className="rounded border border-border bg-secondary px-1.5 font-mono text-[11px] text-muted-foreground"
        >
          {shortcut}
        </kbd>
      )}
      {button && (
        <Button type="submit" className="h-10 px-5">
          Search
        </Button>
      )}
      {suggesting && (
        <>
          <ul
            id={listId}
            role="listbox"
            aria-label="Suggestions"
            hidden={!expanded}
            className="absolute inset-x-0 top-full z-50 mt-1.5 max-h-96 overflow-y-auto rounded-lg border border-border bg-popover py-1 text-sm text-popover-foreground shadow-lg"
          >
            {items.map((suggestion, index) => {
              const detail = suggestionDetail(suggestion);
              return (
                <li
                  key={`${suggestion.kind} ${suggestion.value}`}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === current}
                  aria-label={`${suggestion.label}, ${detail}`}
                  // Keep the focus in the input, so the list stays open until the click.
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onMouseMove={() => {
                    if (index !== current) setActive(index);
                  }}
                  onClick={() => {
                    choose(suggestion);
                  }}
                  className={cn(
                    'flex cursor-pointer items-baseline justify-between gap-3 px-3 py-2',
                    index === current && 'bg-secondary',
                  )}
                >
                  <span className="min-w-0 truncate">{suggestion.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{detail}</span>
                </li>
              );
            })}
          </ul>
          {/* A polite live region (not a status landmark): how many suggestions there are. */}
          <span aria-live="polite" aria-atomic="true" className="sr-only">
            {expanded
              ? `${String(items.length)} ${items.length === 1 ? 'suggestion' : 'suggestions'}; use the up and down arrow keys to choose`
              : ''}
          </span>
        </>
      )}
    </form>
  );
}
