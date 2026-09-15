import type { BusIroh } from '@directus/memory';
import { destroyBus, useBus } from '../../../bus/index.js';
import { destroyEndpoint, initIroh, irohConfigAvailable, useEndpoint, usePeers } from '../../../iroh/index.js';
import { useLogger } from '../../../logger/index.js';

/** Upper bound on how long to let the mesh form before reporting on it */
const SETTLE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 100;

/**
 * Report on this node's iroh identity and which of its allowlisted peers it can actually reach.
 *
 * Exits non-zero when any peer is unreachable, so it can gate a deployment check.
 */
export default async function irohStatus(): Promise<void> {
	const logger = useLogger();

	if (irohConfigAvailable() === false) {
		process.stdout.write('Iroh is not configured. Set IROH_SECRET_KEY and IROH_PEERS to enable it.\n');
		process.exit(1);
	}

	try {
		await initIroh();

		const selfId = useEndpoint().id().toString();

		// The same list is meant to be deployed to every node, so it normally contains this node too.
		// `BusIroh` drops its own address; mirror that or this node is reported unreachable from itself
		const expected = usePeers()
			.map((peer) => peer.id().toString())
			.filter((id) => id !== selfId);

		process.stdout.write(`Endpoint id: ${selfId}\n`);
		process.stdout.write(`Allowlisted peers: ${expected.length}\n\n`);

		// Building the bus is what opens the connections
		const bus = useBus() as Partial<BusIroh>;
		const connected = await settle(() => new Set(bus.connectedPeers?.() ?? []), expected.length);

		for (const peer of expected) {
			process.stdout.write(`  ${connected.has(peer) ? 'connected   ' : 'unreachable '} ${peer}\n`);
		}

		await destroyBus();
		await destroyEndpoint();

		process.stdout.write(`\n${connected.size} of ${expected.length} peers connected\n`);
		process.exit(connected.size === expected.length ? 0 : 1);
	} catch (err: any) {
		logger.error(err);
		process.exit(1);
	}
}

/**
 * Poll until every peer is connected, or the timeout expires.
 *
 * Returning as soon as the mesh is complete keeps the common case well under a second — only a run
 * that is actually going to report an unreachable peer waits out the full timeout.
 */
const settle = async (read: () => Set<string>, expected: number): Promise<Set<string>> => {
	const deadline = Date.now() + SETTLE_TIMEOUT_MS;

	let connected = read();

	while (connected.size < expected && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		connected = read();
	}

	return connected;
};
