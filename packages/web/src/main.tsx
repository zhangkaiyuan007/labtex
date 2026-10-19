// SPA entry: fonts, design tokens, global styles, the stored theme, the persisted query cache and session, then the app.

// Fonts (DESIGN §3.7, ARCH §1.4), self-hosted. Only the Latin faces are in the entry stylesheet: Inter with
// the optical-size axis for the UI, JetBrains Mono for the editor, code and paths. Chinese text uses the
// system font first; Noto Sans SC (400 / 600) is a fallback loaded after the first paint by app/fonts.ts,
// so its @font-face rules no longer block rendering (latency-verify.md G6).
import '@fontsource-variable/inter/opsz.css';
import '@fontsource-variable/jetbrains-mono/index.css';

import './app/styles/tokens.css';
import './app/styles/base.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { loadDeferredFonts } from './app/fonts.ts';
import { App } from './app/layout/AppRoot.tsx';
import { queryClient, restoreQueryCache } from './app/query.ts';
import { preloadRoute } from './app/router.tsx';
import { restoreSessionSnapshot } from './app/stores/session.ts';
import { installPreloadRecovery, registerServiceWorker } from './app/sw/client.ts';
import { applyStoredAppearance } from './app/theme.ts';

// Before the first render, so a forced theme does not flash the system one.
applyStoredAppearance();
// A lazy chunk of an older build that is gone reloads the page once (app/sw/client.ts).
installPreloadRecovery();

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root element');

// The last session's cached server data and the session itself (me, settings, users) first, so the gate and
// the lists paint before their requests return; GET /api/auth/me then checks the session in the background.
// IndexedDB gets at most QUERY_HYDRATE_BUDGET_MS (150 ms) for both together; a slower answer is applied when
// it arrives. The route's page modules are awaited within the same budget (preloadRoute never rejects; router.tsx
// already started them at module load in production), so the first render finds them loaded and never shows
// the page fallback, even when IndexedDB answers before the chunk. A promise chain, not a top-level await: an
// entry module with top-level await cannot be imported by the lazy chunks, so the bundler would split React and
// the shared UI out of the entry into an extra chunk.
void Promise.all([
  restoreQueryCache(queryClient).catch(() => 'none'),
  restoreSessionSnapshot().catch(() => 'none'),
  preloadRoute(location.pathname),
])
  .then(() => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    loadDeferredFonts();
    registerServiceWorker();
  });
