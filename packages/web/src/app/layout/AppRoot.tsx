// The application root: providers (TanStack Query, router), the error boundary, the toast region and
// the route table. main.tsx renders <App/>; tests render it with a memory location.

import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Router, useLocation, type BaseLocationHook, type BaseSearchHook } from 'wouter';
import { setNavigator } from '../links.ts';
import { queryClient as defaultQueryClient } from '../query.ts';
import { AppRoutes } from '../router.tsx';
import { Toaster } from '../ui/Toast.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';

export interface AppProps {
  /** Location hooks (wouter's memoryLocation in tests); the browser location by default. */
  location?: { hook: BaseLocationHook; searchHook?: BaseSearchHook };
  queryClient?: QueryClient;
}

export function App({ location, queryClient = defaultQueryClient }: AppProps) {
  const routed = (
    <>
      <NavigatorBridge />
      <ErrorBoundary>
        <AppRoutes />
      </ErrorBoundary>
      <Toaster />
    </>
  );
  return (
    <QueryClientProvider client={queryClient}>
      {location ? (
        <Router hook={location.hook} searchHook={location.searchHook}>
          {routed}
        </Router>
      ) : (
        routed
      )}
    </QueryClientProvider>
  );
}

/** Lets code outside components (notifications) navigate through the active router. */
function NavigatorBridge() {
  const [, navigate] = useLocation();
  useEffect(() => setNavigator((to, opts) => navigate(to, opts)), [navigate]);
  return null;
}
