import {
  CircleCheckIcon,
  CircleXIcon,
  ClockIcon,
  InfoIcon,
  Loader2Icon,
  TriangleAlertIcon,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/**
 * Status tones shared by every screen: `success` done or valid, `error` failed or invalid,
 * `warning` done with problems or needing a decision, `info` neutral facts, `busy` in progress,
 * `neutral` waiting or inactive, `brand` highlights (e.g. Featured).
 */
export type StatusTone = 'success' | 'error' | 'warning' | 'info' | 'busy' | 'neutral' | 'brand';

const ICON: Record<Exclude<StatusTone, 'brand'>, LucideIcon> = {
  success: CircleCheckIcon,
  error: CircleXIcon,
  warning: TriangleAlertIcon,
  info: InfoIcon,
  busy: Loader2Icon,
  neutral: ClockIcon,
};

const TEXT: Record<StatusTone, string> = {
  success: 'text-success',
  error: 'text-destructive',
  warning: 'text-warning',
  info: 'text-info',
  busy: 'text-primary-text',
  neutral: 'text-muted-foreground',
  brand: 'text-primary-text',
};

const BADGE = {
  success: 'success',
  error: 'destructive',
  warning: 'warning',
  info: 'info',
  busy: 'busy',
  neutral: 'neutral',
  brand: 'default',
} as const;

/**
 * A status as text with a tone: `status` (default) is an icon and coloured text, for table cells
 * and headers; `pill` is a rounded badge, for compact facts such as visibility. The label is
 * always visible text, so tests and screen readers read the same words.
 */
export function StatusBadge({
  tone,
  children,
  appearance = 'status',
  icon,
  className,
}: {
  readonly tone: StatusTone;
  readonly children: ReactNode;
  readonly appearance?: 'status' | 'pill';
  /** Replaces the tone's icon; `null` shows none. */
  readonly icon?: LucideIcon | null;
  readonly className?: string;
}) {
  const Icon =
    icon === undefined ? (tone === 'brand' ? undefined : ICON[tone]) : (icon ?? undefined);
  if (appearance === 'pill') {
    return (
      <Badge variant={BADGE[tone]} className={className}>
        {Icon !== undefined && <Icon aria-hidden="true" />}
        {children}
      </Badge>
    );
  }
  return (
    <span
      data-slot="status"
      className={cn(
        'inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap',
        TEXT[tone],
        className,
      )}
    >
      {Icon !== undefined && (
        <Icon
          aria-hidden="true"
          className={cn(
            'size-4 shrink-0',
            tone === 'busy' && 'animate-spin motion-reduce:animate-none',
          )}
        />
      )}
      {children}
    </span>
  );
}
