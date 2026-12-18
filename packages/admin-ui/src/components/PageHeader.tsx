import { Fragment, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The top of every screen: an optional eyebrow, the serif page title (the page's only <h1>),
 * a description, a row of facts (`meta`, separated by dots) and the page actions on the right.
 * `children` render below it, e.g. the tabs of a work.
 */
export function PageHeader({
  title,
  eyebrow,
  description,
  meta,
  actions,
  children,
  className,
}: {
  readonly title: ReactNode;
  readonly eyebrow?: ReactNode;
  readonly description?: ReactNode;
  readonly meta?: readonly ReactNode[];
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  return (
    <header className={cn('grid gap-5', className)}>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          {eyebrow !== undefined && (
            <p className="mb-1 text-xs font-medium tracking-wider text-muted-foreground uppercase">
              {eyebrow}
            </p>
          )}
          <h1 className="font-heading text-[28px] leading-tight font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {description !== undefined && (
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{description}</p>
          )}
          {meta !== undefined && meta.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              {meta.map((item, index) => (
                <Fragment key={index}>
                  {index > 0 && (
                    <span aria-hidden="true" className="text-input">
                      ·
                    </span>
                  )}
                  <span>{item}</span>
                </Fragment>
              ))}
            </div>
          )}
        </div>
        {actions !== undefined && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </div>
      {children}
    </header>
  );
}

/** A section heading inside a page (`<h2>`, serif), with an optional description. */
export function SectionTitle({
  children,
  description,
  className,
}: {
  readonly children: ReactNode;
  readonly description?: ReactNode;
  readonly className?: string;
}) {
  return (
    <div className={className}>
      <h2 className="font-heading text-[17px] font-semibold text-foreground">{children}</h2>
      {description !== undefined && (
        <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p>
      )}
    </div>
  );
}
