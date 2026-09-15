import { destroyEndpoint, initIroh, irohConfigAvailable, useEndpoint } from '../../../iroh/index.js';
import { useLogger } from '../../../logger/index.js';

/** How long to wait for a home relay before falling back to whatever addresses are known */
const RELAY_TIMEOUT_MS = 5000;

/**
 * Print this node's endpoint ticket — the id plus the relay and direct addresses peers need to
 * reach it. Goes in every other node's `IROH_PEERS`.
 */
export default async function irohTicket(): Promise<void> {
	const logger = useLogger();

	if (irohConfigAvailable() === false) {
		process.stdout.write('Iroh is not configured. Set IROH_SECRET_KEY to enable it.\n');
		process.exit(1);
	}

	try {
		// A no-op when the entry point already bound the shared endpoint — binding a second one would
		// collide on IROH_BIND_ADDR
		await initIroh();

		// See the note in `key.ts` on why this isn't a module-scope import
		const { EndpointTicket } = await import('@number0/iroh');

		const endpoint = useEndpoint();

		// Relayed addresses are only known once the endpoint is online. With relays disabled that
		// never resolves, and the pinned bind address is all the ticket needs anyway
		await Promise.race([endpoint.online(), new Promise((resolve) => setTimeout(resolve, RELAY_TIMEOUT_MS))]);

		process.stdout.write(`${EndpointTicket.fromAddr(endpoint.addr()).toString()}\n`);

		await destroyEndpoint();
		process.exit(0);
	} catch (err: any) {
		logger.error(err);
		process.exit(1);
	}
}
