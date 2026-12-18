import { CheckIcon, XIcon } from 'lucide-react';
import { Fragment } from 'react';
import type { BatchStatus } from '../../api/client.js';
import { cn } from '@/lib/utils';

type StepState = 'done' | 'current' | 'error' | 'todo';

const STEP_WORDS: Record<StepState, string> = {
  done: 'done',
  current: 'current step',
  error: 'needs attention',
  todo: 'not started',
};

function stepStates(status: BatchStatus): readonly [StepState, StepState, StepState, StepState] {
  switch (status) {
    case 'created':
      return ['current', 'todo', 'todo', 'todo'];
    case 'validating':
      return ['done', 'current', 'todo', 'todo'];
    case 'invalid':
      return ['done', 'error', 'todo', 'todo'];
    case 'valid':
      return ['done', 'done', 'current', 'todo'];
    case 'approved':
    case 'running':
      return ['done', 'done', 'done', 'current'];
    case 'completed':
      return ['done', 'done', 'done', 'done'];
    case 'completed_with_errors':
    case 'failed':
      return ['done', 'done', 'done', 'error'];
  }
}

const STEPS = ['Upload sheet & files', 'Validate', 'Approve', 'Process'] as const;

/** Where a batch is in upload → validate → approve → process. */
export function BatchSteps({ status }: { readonly status: BatchStatus }) {
  const states = stepStates(status);
  return (
    <ol aria-label="Batch steps" className="flex flex-wrap items-center gap-x-2 gap-y-3">
      {STEPS.map((label, index) => {
        const state = states[index] ?? 'todo';
        return (
          <Fragment key={label}>
            <li
              aria-current={state === 'current' ? 'step' : undefined}
              className="flex items-center gap-2"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold',
                  state === 'done' && 'bg-success text-background',
                  state === 'current' &&
                    'bg-primary text-primary-foreground ring-4 ring-primary/15',
                  state === 'error' &&
                    'bg-destructive text-destructive-foreground ring-4 ring-destructive/15',
                  state === 'todo' && 'bg-secondary text-muted-foreground ring-1 ring-input',
                )}
              >
                {state === 'done' ? (
                  <CheckIcon className="size-3.5" />
                ) : state === 'error' ? (
                  <XIcon className="size-3.5" />
                ) : (
                  index + 1
                )}
              </span>
              <span
                className={cn(
                  'text-sm',
                  state === 'todo' ? 'text-muted-foreground' : 'font-medium text-foreground',
                )}
              >
                {label}
                <span className="sr-only">: {STEP_WORDS[state]}</span>
              </span>
            </li>
            {index < STEPS.length - 1 && (
              <li aria-hidden="true" className="mx-1 hidden h-px w-8 bg-input sm:block" />
            )}
          </Fragment>
        );
      })}
    </ol>
  );
}
