import { initIroh } from '../iroh/index.js';

// See `start.ts` — fail fast on a broken iroh configuration. This is the entry point used in
// production (`cli.js start`)
await initIroh();

const { createCli } = await import('./index.js');

createCli()
	.then((program) => program.parseAsync(process.argv))
	.catch((err) => {
		// eslint-disable-next-line no-console
		console.error(err);
		process.exit(1);
	});
