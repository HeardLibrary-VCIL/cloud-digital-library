import { useState } from 'react';

/**
 * Page navigation over keyset cursors (the API has no page numbers): remembers the cursor of
 * every page visited, so Previous works and Next appears while the API reports more.
 */
export function useCursorPages() {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [index, setIndex] = useState(0);
  return {
    cursor: cursors[index],
    /** 1-based. */
    currentPageIndex: index + 1,
    pagesCount: cursors.length,
    reset() {
      setCursors([undefined]);
      setIndex(0);
    },
    /** Go to page `page` (1-based); `nextCursor` is the current page's, to open the next one. */
    go(page: number, nextCursor: string | null | undefined) {
      const target = page - 1;
      if (target === cursors.length && nextCursor) {
        setCursors([...cursors, nextCursor]);
        setIndex(target);
      } else if (target >= 0 && target < cursors.length) {
        setIndex(target);
      }
    },
  };
}

export type CursorPages = ReturnType<typeof useCursorPages>;
