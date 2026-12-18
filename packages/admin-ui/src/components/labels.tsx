import { Building2Icon, GlobeIcon, LockIcon } from 'lucide-react';
import type { Visibility, WorkBehavior, WorkType } from '../api/client.js';
import { StatusBadge } from './StatusBadge.js';

export const VISIBILITY_OPTIONS: { value: Visibility; label: string; description: string }[] = [
  { value: 'private', label: 'Private', description: 'Staff only' },
  { value: 'institution', label: 'Institution', description: 'CU users only' },
  { value: 'public', label: 'Public', description: 'Anyone, once published' },
];

export const WORK_TYPE_OPTIONS: { value: WorkType; label: string }[] = [
  { value: 'image', label: 'Image' },
  { value: 'audio', label: 'Audio' },
  { value: 'video', label: 'Video' },
  { value: 'document', label: 'Document' },
];

export const BEHAVIOR_OPTIONS: { value: NonNullable<WorkBehavior> | ''; label: string }[] = [
  { value: '', label: '(default)' },
  { value: 'individuals', label: 'Individuals' },
  { value: 'paged', label: 'Paged' },
  { value: 'continuous', label: 'Continuous' },
];

const VISIBILITY_LOOK = {
  public: ['success', GlobeIcon],
  institution: ['info', Building2Icon],
  private: ['neutral', LockIcon],
} as const;

export function VisibilityLabel({ value }: { value: Visibility }) {
  const [tone, icon] = VISIBILITY_LOOK[value];
  const label = VISIBILITY_OPTIONS.find((o) => o.value === value)?.label ?? value;
  return (
    <StatusBadge tone={tone} icon={icon} appearance="pill">
      {label}
    </StatusBadge>
  );
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Denver',
  });
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit] ?? ''}`;
}

/** A running time as `m:ss` or `h:mm:ss`. */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${String(minutes)}:${seconds}`;
}
