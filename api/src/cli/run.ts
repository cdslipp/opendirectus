import { initIroh } from '../iroh/index.js';

// See `start.ts` — the same ordering constraint applies here, and this is the entry point used in
// production (`cli.js start`). Skipping it would not degrade to a local bus: `useBus()` would pick
// the iroh branch and `useEndpoint()` would throw from inside the import graph
await initIroh();

const { createCli } = await import('./index.js');

createCli()
	.then((program) => program.parseAsync(process.argv))
	.catch((err) => {
		// eslint-disable-next-line no-console
		console.error(err);
		process.exit(1);
	});
