import { publicApi } from './env.js';

/**
 * Wakes the Public API's database before the tests (it pauses when idle; resuming takes about
 * 15 s, more after a long pause), so no test spends its time budget on the "waking up" screen.
 * A deployed site's API is read from its `config.json`.
 */
export default async function wake(): Promise<void> {
  const site = process.env['PUBLIC_SITE_URL']?.replace(/\/+$/, '');
  const api =
    site !== undefined
      ? ((await (await fetch(`${site}/config.json`)).json()) as { apiBaseUrl: string }).apiBaseUrl
      : await publicApi();
  const deadline = Date.now() + 240_000;
  for (;;) {
    const response = await fetch(`${api}/search?limit=1&q=wake${String(Date.now())}`);
    if (response.ok) return;
    if (response.status !== 503 || Date.now() > deadline) {
      throw new Error(`${api}/search answered ${String(response.status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}
