import { InfoIcon } from 'lucide-react';
import { Link } from 'react-router';
import type { Work } from '../../api/client.js';
import { useFileSets, useWorkCollections } from '../../api/queries.js';
import { formatDate } from '../../components/labels.js';
import { Thumbnail } from '../../components/Thumbnail.js';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Beside the About form on wide screens: the work's representative image, its files and
 * collections and who saved it last, and a note on how validation works.
 */
export function WorkRecordCard({ work }: { work: Work }) {
  const fileSets = useFileSets(work.id);
  const collections = useWorkCollections(work.id);
  const access = fileSets.data?.filter((f) => f.role === 'A').length ?? 0;
  const preservation = fileSets.data?.filter((f) => f.role === 'P').length ?? 0;
  const loading = <Skeleton className="h-4 w-24" />;
  return (
    <aside aria-label="About this record" className="grid content-start gap-4">
      <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
        <Thumbnail
          fileSetId={work.representativeFileSetId ?? fileSets.data?.find((f) => f.hasImage)?.id}
          size={480}
          className="h-56 w-full rounded-none bg-secondary object-contain p-3 ring-0"
        />
        <dl className="grid gap-2 border-t p-4 text-[13px]">
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Files</dt>
            <dd className="text-right">
              {fileSets.isPending
                ? loading
                : fileSets.isError
                  ? '—'
                  : `${String(access)} access · ${String(preservation)} preservation`}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Collections</dt>
            <dd className="min-w-0 text-right">
              {collections.isPending ? (
                loading
              ) : collections.isError ? (
                '—'
              ) : collections.data.length === 0 ? (
                'None'
              ) : (
                <ul className="grid gap-0.5">
                  {collections.data.map((c) => (
                    <li key={c.id} className="truncate">
                      <Link
                        to={`/collections/${c.id}`}
                        className="underline-offset-4 hover:underline"
                      >
                        {c.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Saved</dt>
            <dd className="min-w-0 truncate text-right" title={formatDate(work.updatedAt)}>
              v{work.version} · {work.updatedBy}
            </dd>
          </div>
        </dl>
      </div>
      <div className="rounded-xl border bg-card p-4 text-[13px] text-muted-foreground shadow-xs">
        <InfoIcon aria-hidden="true" className="mb-1.5 size-4 text-info" />
        Validation runs the API’s own validator in the browser, so the form reports exactly what the
        server would refuse.
      </div>
    </aside>
  );
}
