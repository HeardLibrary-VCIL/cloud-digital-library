import { useQuery } from '@tanstack/react-query';
import { unwrap, type Schemas } from './client.js';
import { useApi } from './queries.js';

export type Dashboard = Schemas['Dashboard'];
export type DashboardWork = Schemas['DashboardWork'];
export type DashboardCollection = Schemas['DashboardCollection'];
export type DashboardBatch = Schemas['DashboardBatch'];

export const dashboardKey = ['dashboard'] as const;

/**
 * The home page summary (`GET /dashboard`); the sidebar reads its counts too. Refetched when a
 * screen mounts after 30 s, so counts follow edits made elsewhere without invalidation wiring.
 */
export function useDashboard() {
  const api = useApi();
  return useQuery({
    queryKey: dashboardKey,
    queryFn: async () => unwrap(await api.GET('/dashboard')).data,
    staleTime: 30_000,
  });
}
