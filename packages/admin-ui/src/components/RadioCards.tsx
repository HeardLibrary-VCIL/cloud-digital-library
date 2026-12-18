import type { LucideIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { cn } from '@/lib/utils';

/** A choice in <RadioCards>: its label is the radio's accessible name, `description` its hint. */
export interface RadioCardOption<V extends string> {
  readonly value: V;
  readonly label: string;
  readonly description?: ReactNode;
  readonly icon?: LucideIcon;
}

/**
 * One choice from two to four options shown side by side as cards (an export's format), under a
 * visible `label` that names the radio group: the whole card selects; arrow keys move between
 * them. It lays out its own label, so it goes in a form without <FormField>.
 */
export function RadioCards<V extends string>({
  label,
  options,
  value,
  onValueChange,
  disabled = false,
  className,
}: {
  readonly label: ReactNode;
  readonly options: readonly RadioCardOption<V>[];
  readonly value: V;
  readonly onValueChange: (value: V) => void;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const id = useId();
  return (
    <div data-slot="form-field" className="grid content-start gap-1.5">
      <p id={`${id}-label`} className="text-sm font-medium text-foreground">
        {label}
      </p>
      <RadioGroup
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          const option = options.find((o) => o.value === next);
          if (option !== undefined) onValueChange(option.value);
        }}
        aria-labelledby={`${id}-label`}
        className={cn('grid gap-3 sm:grid-cols-2', className)}
      >
        {options.map((option) => {
          const labelId = `${id}-${option.value}-label`;
          const hintId = `${id}-${option.value}-hint`;
          const Icon = option.icon;
          return (
            <label
              key={option.value}
              className="flex cursor-pointer gap-3 rounded-lg border border-input bg-card p-3.5 transition-colors hover:bg-secondary/60 has-data-checked:border-primary has-data-checked:bg-primary/5 has-data-checked:ring-1 has-data-checked:ring-primary has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50 has-data-disabled:cursor-not-allowed has-data-disabled:opacity-60"
            >
              <RadioGroupItem
                value={option.value}
                aria-labelledby={labelId}
                {...(option.description !== undefined ? { 'aria-describedby': hintId } : {})}
                className="mt-0.5"
              />
              <span className="grid min-w-0 content-start gap-0.5">
                <span
                  id={labelId}
                  className="flex items-center gap-2 text-sm font-medium text-foreground"
                >
                  {Icon !== undefined && (
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  {option.label}
                </span>
                {option.description !== undefined && (
                  <span id={hintId} className="text-[13px] text-muted-foreground">
                    {option.description}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </RadioGroup>
    </div>
  );
}
