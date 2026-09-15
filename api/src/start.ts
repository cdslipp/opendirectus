import { initIroh } from './iroh/index.js';

// Must happen before the server's import graph is evaluated: `cache.ts` calls `useBus()` at module
// scope, and binding an iroh endpoint is asynchronous. No-op unless iroh is configured
await initIroh();

const { startServer } = await import('./server.js');

startServer();
