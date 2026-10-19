// Setup of the vitest `web` project (wired in by vitest.config.ts when this file exists).
// The project runs without `globals`, so Testing Library cannot register its own cleanup; do it here.

import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
