import { Loader2Icon, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Asks before an action that cannot be undone, or that starts work (an `alertdialog`: focus
 * starts on Cancel, Escape cancels). `danger` makes the confirm button red. While `busy`, the
 * confirm button shows a spinner and the dialog stays open; the caller closes it by setting
 * `open` to false when the action is done.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'default',
  icon: Icon,
  busy = false,
  confirmDisabled = false,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly tone?: 'default' | 'danger';
  readonly icon?: LucideIcon;
  readonly busy?: boolean;
  /** Disables the confirm button, e.g. until a choice in the dialog is made. */
  readonly confirmDisabled?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <AlertDialogContent className="max-w-[440px]! gap-6 p-6 shadow-2xl">
        <div className="flex items-start gap-3">
          {Icon !== undefined && (
            <span
              aria-hidden="true"
              className={cn(
                'grid size-9 shrink-0 place-items-center rounded-full',
                tone === 'danger'
                  ? 'bg-destructive/10 text-destructive'
                  : 'bg-primary/10 text-primary-text',
              )}
            >
              <Icon className="size-4.5" />
            </span>
          )}
          <div className="grid min-w-0 flex-1 gap-1.5">
            <AlertDialogTitle className="font-heading text-lg font-semibold">
              {title}
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="text-sm text-muted-foreground">
              {children}
            </AlertDialogDescription>
          </div>
        </div>
        <AlertDialogFooter className="mx-0 mb-0 flex-row justify-end gap-2 border-0 bg-transparent p-0">
          <AlertDialogCancel variant="ghost" disabled={busy}>
            {cancelLabel}
          </AlertDialogCancel>
          <Button
            variant={tone === 'danger' ? 'destructive' : 'default'}
            disabled={busy || confirmDisabled}
            aria-busy={busy || undefined}
            onClick={onConfirm}
          >
            {busy && <Loader2Icon aria-hidden="true" className="animate-spin" />}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
