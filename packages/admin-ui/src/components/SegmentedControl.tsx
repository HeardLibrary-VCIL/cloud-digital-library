import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import { cn } from '@/lib/utils';

/** A segment of a <SegmentedControl>; `count` shows after the label (e.g. rows per status). */
export interface Segment<V extends string> {
  readonly value: V;
  readonly label: string;
  readonly count?: number;
}

/**
 * A row of mutually exclusive filters (show all rows, only updated, only errors): toggle buttons
 * in a named group, exactly one pressed. Each button's name is its label and count.
 */
export function SegmentedControl<V extends string>({
  label,
  segments,
  value,
  onValueChange,
  className,
}: {
  /** Names the group for assistive technology ("Show rows"). */
  readonly label: string;
  readonly segments: readonly Segment<V>[];
  readonly value: V;
  readonly onValueChange: (value: V) => void;
  readonly className?: string;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      value={[value]}
      onValueChange={(next) => {
        const segment = segments.find((s) => s.value === next[0]);
        if (segment !== undefined) onValueChange(segment.value);
      }}
      className={cn(
        'inline-flex flex-wrap rounded-lg bg-secondary p-0.5 ring-1 ring-border',
        className,
      )}
    >
      {segments.map((segment) => (
        <Toggle
          key={segment.value}
          value={segment.value}
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-3 text-[13px] font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-pressed:bg-card data-pressed:text-foreground data-pressed:shadow-xs"
        >
          {segment.label}{' '}
          {segment.count !== undefined && (
            <span className="text-muted-foreground tabular-nums">
              {segment.count.toLocaleString('en-US')}
            </span>
          )}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
