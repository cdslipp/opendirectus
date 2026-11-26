import { initIroh } from './iroh/index.js';

// Bind the iroh endpoint before anything else so a bad key, malformed peer list or failed bind stops
// the process here with the real error. Not needed for correctness — the bus waits on the bind
// itself — but otherwise those failures would only surface as bus transport warnings. No-op unless
// iroh is configured
await initIroh();

const { startServer } = await import('./server.js');

startServer();
