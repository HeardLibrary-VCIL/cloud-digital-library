import { ChevronRightIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';

/**
 * One panel of a long form that opens and closes: the serif `<h2>` is the toggle button, with a
 * count of its items and an error badge ("2 to fix") that stays visible while it is closed.
 * `actions` (e.g. "Add title") sit on the right. Give it an `id` so a `SectionIndex` can jump
 * to it; the content is only rendered while it is open.
 */
export function FormSection({
  id,
  title,
  count,
  problems = 0,
  description,
  actions,
  open,
  onOpenChange,
  children,
  className,
}: {
  readonly id: string;
  readonly title: string;
  /** How many items it holds, shown after the title. */
  readonly count?: number;
  /** Errors inside it. */
  readonly problems?: number;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const descriptionId = useId();
  return (
    <section id={id} className={cn('scroll-mt-20 rounded-xl border bg-card shadow-xs', className)}>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-5 py-4">
          <div className="min-w-0">
            <h2 className="font-heading text-[17px] font-semibold text-foreground">
              <CollapsibleTrigger
                {...(description !== undefined ? { 'aria-describedby': descriptionId } : {})}
                className="group/trigger -mx-1 flex cursor-pointer items-center gap-1.5 rounded-md px-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]/trigger:rotate-90"
                />
                {/* The spaces keep "Names 2 1 to fix" apart in the button's accessible name. */}
                <span>{title}</span>
                {count !== undefined && count > 0 && (
                  <>
                    {' '}
                    <span className="font-sans text-sm font-normal text-muted-foreground">
                      {count}
                    </span>
                  </>
                )}
                {problems > 0 && (
                  <>
                    {' '}
                    <Badge variant="destructive" className="ml-1 font-sans">
                      {problems} to fix
                    </Badge>
                  </>
                )}
              </CollapsibleTrigger>
            </h2>
            {description !== undefined && (
              <p id={descriptionId} className="mt-0.5 pl-5.5 text-[13px] text-muted-foreground">
                {description}
              </p>
            )}
          </div>
          {actions !== undefined && <div className="flex items-center gap-2">{actions}</div>}
        </div>
        <CollapsibleContent className="px-5 pb-5">{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}
