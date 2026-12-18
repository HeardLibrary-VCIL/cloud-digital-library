import { CircleXIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';
import { ApiError } from '../api/client.js';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/** A one-sentence explanation of a failed request for staff. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 403:
        return 'Your account’s group does not allow this. Ask an admin for access.';
      case 404:
        return 'It no longer exists; it may have been deleted.';
      case 412:
        return 'Someone else changed this since you opened it. Reload to see their version; your unsaved edits will be lost.';
      case 503:
        return 'The database is waking up (about 15 seconds). Try again in a moment.';
      default:
        return error.message;
    }
  }
  if (error instanceof TypeError) return 'The network request failed. Check your connection.';
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/**
 * A failed request: what happened and what to do next, with Retry (or Reload, for a stale
 * edit) when the caller can repeat it. A cold database (503) is a warning, not an error.
 */
export function ProblemAlert({
  error,
  header = 'The request failed',
  onRetry,
  className,
}: {
  error: unknown;
  header?: string;
  onRetry?: () => void;
  className?: string;
}) {
  const waking = error instanceof ApiError && error.status === 503;
  const Icon = waking ? TriangleAlertIcon : CircleXIcon;
  return (
    <Alert variant={waking ? 'warning' : 'destructive'} className={className}>
      <Icon aria-hidden="true" />
      <AlertTitle>{header}</AlertTitle>
      <AlertDescription>{describeError(error)}</AlertDescription>
      {onRetry !== undefined && (
        <AlertAction>
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RefreshCwIcon aria-hidden="true" />
            {error instanceof ApiError && error.status === 412 ? 'Reload' : 'Retry'}
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}
