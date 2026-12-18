import { Trash2Icon } from 'lucide-react';
import type { ReactNode } from 'react';
import { ConfirmDialog } from './ConfirmDialog.js';

/** Confirmation dialog for irreversible deletes. */
export function ConfirmDelete(props: {
  readonly visible: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open={props.visible}
      title={props.title}
      confirmLabel="Delete"
      tone="danger"
      icon={Trash2Icon}
      busy={props.busy}
      onCancel={props.onCancel}
      onConfirm={props.onConfirm}
    >
      {props.children}
    </ConfirmDialog>
  );
}
