import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import type { Session } from '../auth/session.js';
import type { UiConfig } from '../config.js';
import { useMe } from '../api/queries.js';
import { hasRole } from './roles.js';
import type { Role } from '../api/client.js';
import { xhrUploader, type Uploader } from '../api/upload.js';
import { DEFAULT_BRAND, type Brand } from '../theme/theme.js';

/** App-wide state: the stage configuration, the session, the brand, toasts and breadcrumbs. */

export interface AppServices {
  readonly config: UiConfig;
  readonly session: Session;
  /** Presigned S3 uploads (XMLHttpRequest by default; tests pass a fake). */
  readonly uploader?: Uploader;
  /** Opens a download URL (a page navigation by default; tests pass a fake). */
  readonly openUrl?: (url: string) => void;
  /** Name and logo from the deployment's `/theme.json` (the default brand without one). */
  readonly brand?: Brand;
}

export const ServicesContext = createContext<AppServices | undefined>(undefined);

export function useServices(): AppServices {
  const services = useContext(ServicesContext);
  if (services === undefined) throw new Error('useServices outside <ServicesContext>');
  return services;
}

export function useUploader(): Uploader {
  return useServices().uploader ?? xhrUploader;
}

export function useOpenUrl(): (url: string) => void {
  const { openUrl } = useServices();
  return (
    openUrl ??
    ((url) => {
      window.location.assign(url);
    })
  );
}

export function useBrand(): Brand {
  return useServices().brand ?? DEFAULT_BRAND;
}

/** The caller's role and whether it reaches `minimum`; false while unknown. */
export function useCan(minimum: Role): boolean {
  const me = useMe();
  return hasRole(me.data?.role, minimum);
}

export interface Notice {
  readonly type: 'success' | 'error' | 'info' | 'warning';
  readonly content: ReactNode;
}

/** A breadcrumb: the label and the in-app path it links to. */
export interface Crumb {
  readonly text: string;
  readonly href: string;
}

interface ShellState {
  readonly breadcrumbs: readonly Crumb[];
  readonly setBreadcrumbs: (items: readonly Crumb[]) => void;
}

const ShellContext = createContext<ShellState | undefined>(undefined);

export function ShellProvider({ children }: { children: ReactNode }) {
  const [breadcrumbs, setBreadcrumbs] = useState<readonly Crumb[]>([]);
  const value = useMemo(() => ({ breadcrumbs, setBreadcrumbs }), [breadcrumbs]);
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

function useShell(): ShellState {
  const shell = useContext(ShellContext);
  if (shell === undefined) throw new Error('useShell outside <ShellProvider>');
  return shell;
}

/**
 * Shows a toast (the shell's `<Toaster>`, bottom right). Success and info toasts close by
 * themselves; errors and warnings stay until dismissed, since they need reading.
 */
export function notify(notice: Notice): void {
  const show = {
    success: toast.success,
    error: toast.error,
    info: toast.info,
    warning: toast.warning,
  }[notice.type];
  show(notice.content, {
    duration: notice.type === 'success' || notice.type === 'info' ? 6000 : Infinity,
    closeButton: true,
  });
}

export function useNotify(): (notice: Notice) => void {
  return notify;
}

export function useBreadcrumbItems(): readonly Crumb[] {
  return useShell().breadcrumbs;
}

/** Sets the page's breadcrumbs; `items` must be stable or derived from stable values. */
export function useBreadcrumbs(items: readonly Crumb[]): void {
  const { setBreadcrumbs } = useShell();
  const key = JSON.stringify(items);
  useEffect(() => {
    setBreadcrumbs(JSON.parse(key) as Crumb[]);
  }, [key, setBreadcrumbs]);
}
