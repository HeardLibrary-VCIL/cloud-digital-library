import './zod-config.js';
// Self-hosted fonts (the CSP allows fonts from the UI's own origin only).
import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4';
import '@fontsource-variable/jetbrains-mono';
import './styles/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createAdminClient } from './api/client.js';
import { App } from './app/App.js';
import { Session } from './auth/session.js';
import { loadConfig } from './config.js';
import { applyColorMode } from './theme/color-mode.js';
import { applyTheme, brandOf, loadTheme } from './theme/theme.js';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');
const root = createRoot(container);
applyColorMode();

try {
  const [config, theme] = await Promise.all([loadConfig(), loadTheme()]);
  if (theme !== undefined) applyTheme(theme);
  const session = new Session(config, {
    storage: window.sessionStorage,
    origin: window.location.origin,
    redirect: (url) => {
      window.location.assign(url);
    },
  });
  const api = createAdminClient({
    getToken: () => session.getAccessToken(),
    onUnauthorized: () => {
      // The token was refused (revoked, or the user was removed): sign in again.
      session.forget();
      void session.signIn(`${window.location.pathname}${window.location.search}`);
    },
  });
  root.render(
    <StrictMode>
      <App services={{ config, session, brand: brandOf(theme) }} api={api} />
    </StrictMode>,
  );
} catch (error) {
  root.render(
    <main className="mx-auto max-w-xl p-8">
      <h1 className="font-heading text-2xl font-semibold">The staff interface could not start</h1>
      <p className="mt-2 text-muted-foreground">
        {error instanceof Error ? error.message : String(error)}
      </p>
    </main>,
  );
}
