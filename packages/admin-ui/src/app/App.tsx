import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CompassIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { createBrowserRouter, RouterProvider, type RouteObject } from 'react-router';
import type { AdminClient } from '../api/client.js';
import { ApiContext, retryDelay, shouldRetry } from '../api/queries.js';
import { CALLBACK_PATH, SIGNED_OUT_PATH } from '../auth/session.js';
import { BatchesPage } from '../pages/BatchesPage.js';
import { BatchPage } from '../pages/BatchPage.js';
import { CollectionPage, NewCollectionPage } from '../pages/CollectionPage.js';
import { CollectionsPage } from '../pages/CollectionsPage.js';
import { HomePage } from '../pages/HomePage.js';
import { ExportsPage } from '../pages/ExportsPage.js';
import { ImportPage, ImportsPage } from '../pages/ImportsPage.js';
import { NewWorkPage } from '../pages/NewWorkPage.js';
import { WorkPage } from '../pages/WorkPage.js';
import { WorksPage } from '../pages/WorksPage.js';
import { ButtonLink } from '../components/ButtonLink.js';
import { EmptyState } from '../components/EmptyState.js';
import { AppShell } from './AppShell.js';
import { CallbackPage, RequireSession, SignedOutPage } from './auth-pages.js';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ServicesContext, ShellProvider, useBreadcrumbs, type AppServices } from './context.js';

function NotFoundPage() {
  useBreadcrumbs([]);
  return (
    <div className="grid gap-6">
      <h1 className="sr-only">Page not found</h1>
      <EmptyState
        icon={CompassIcon}
        title="Page not found"
        description="The address may be mistyped, or the page has moved."
        action={<ButtonLink to="/works">Go to works</ButtonLink>}
      />
    </div>
  );
}

export const ROUTES: RouteObject[] = [
  { path: CALLBACK_PATH, element: <CallbackPage /> },
  { path: SIGNED_OUT_PATH, element: <SignedOutPage /> },
  {
    path: '/',
    element: (
      <RequireSession>
        <ShellProvider>
          <AppShell />
        </ShellProvider>
      </RequireSession>
    ),
    children: [
      { index: true, element: <HomePage /> },
      { path: 'works', element: <WorksPage /> },
      { path: 'works/new', element: <NewWorkPage /> },
      { path: 'works/:id', element: <WorkPage /> },
      { path: 'collections', element: <CollectionsPage /> },
      { path: 'collections/new', element: <NewCollectionPage /> },
      { path: 'collections/:id', element: <CollectionPage /> },
      { path: 'batches', element: <BatchesPage /> },
      { path: 'batches/:id', element: <BatchPage /> },
      { path: 'exports', element: <ExportsPage /> },
      { path: 'imports', element: <ImportsPage /> },
      { path: 'imports/:id', element: <ImportPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
];

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry, retryDelay, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
}

/**
 * Providers around a router (the browser router in the app, a memory router in tests). Base UI
 * renders no inline <style> elements (`disableStyleElements`): the stage's CSP allows none, and
 * `styles/base.css` carries the one rule they would add.
 */
export function Providers(props: {
  services: AppServices;
  api: AdminClient;
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <ServicesContext.Provider value={props.services}>
      <ApiContext.Provider value={props.api}>
        <QueryClientProvider client={props.queryClient}>
          <CSPProvider disableStyleElements>
            <TooltipProvider>{props.children}</TooltipProvider>
          </CSPProvider>
        </QueryClientProvider>
      </ApiContext.Provider>
    </ServicesContext.Provider>
  );
}

export function App(props: { services: AppServices; api: AdminClient }) {
  const router = createBrowserRouter(ROUTES);
  return (
    <Providers services={props.services} api={props.api} queryClient={createQueryClient()}>
      <RouterProvider router={router} />
    </Providers>
  );
}
