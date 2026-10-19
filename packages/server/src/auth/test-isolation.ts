// Keeps the auth tests independent of the other work packages' modules (ARCH §11.0: during the parallel
// phase every WP develops against WP0's fakes). main.ts imports every module entry; these mocks replace the
// entries of WP2–WP8 with inert stubs, so an unfinished module elsewhere can neither break nor influence
// these tests. Their services are WP0's fakes anyway (startAuthTestServer passes them as overrides); only
// the route registrations disappear, which no auth test calls.
//
// Import this module first in every auth test that starts a server: `import './test-isolation.ts';`.

import { vi } from 'vitest';

vi.mock('../channels/index.ts', () => ({
  createChannels: () => { throw new Error('auth tests: channels are overridden with FakeChannels'); },
  channelRoutes: () => {},
}));
vi.mock('../projects/index.ts', () => ({
  createProjects: () => { throw new Error('auth tests: projects are overridden with FakeProjects'); },
  projectRoutes: () => {},
}));
vi.mock('../collab/index.ts', () => ({
  createCollab: () => { throw new Error('auth tests: collab is overridden with fakes'); },
}));
vi.mock('../comments/index.ts', () => ({
  createComments: () => { throw new Error('auth tests: comments are overridden with FakeComments'); },
  commentRoutes: () => {},
}));
vi.mock('../compile/index.ts', () => ({
  createCompile: () => { throw new Error('auth tests: compile is overridden with FakeCompile'); },
  createWorkerPort: () => { throw new Error('auth tests: compile is overridden with FakeCompile'); },
  compileRoutes: () => {},
}));
vi.mock('../history/index.ts', () => ({
  createHistory: () => { throw new Error('auth tests: history is overridden with FakeHistory'); },
  historyRoutes: () => {},
}));
