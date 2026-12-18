import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, expectResponse, RECORD, USERS, type TestApi } from './support.js';

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api.close();
});

interface DashboardBody {
  works: { total: number; private: number };
  attention: { unpublishedWorks: { accessionNumber: string; title: string | null }[] };
  recentWorks: { accessionNumber: string }[];
}

describe('GET /dashboard', () => {
  it('summarises the catalogue for any staff role', async () => {
    await api
      .as(USERS.editor)
      .request('POST', '/works', { body: { accessionNumber: 'COU-PH-0001', mods: RECORD } });
    const response = await api.as(USERS.viewer).request('GET', '/dashboard');
    const body = await expectResponse<DashboardBody>(response, 'GET', '/dashboard', 200);
    expect(body.works).toMatchObject({ total: 1, private: 1 });
    expect(body.attention.unpublishedWorks).toEqual([
      expect.objectContaining({
        accessionNumber: 'COU-PH-0001',
        title: 'Flatirons from Chautauqua',
      }),
    ]);
    expect(body.recentWorks.map((w) => w.accessionNumber)).toEqual(['COU-PH-0001']);
  });

  it('needs a staff group', async () => {
    const response = await api.as(USERS.none).request('GET', '/dashboard');
    expect(response.status).toBe(403);
  });
});
