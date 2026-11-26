import type { Connection, Endpoint, Incoming } from '@number0/iroh';
import { expect, test, vi } from 'vitest';
import { IrohRouter } from './router.js';

function createFakeIncoming(alpn: string) {
	const connection = {
		alpn: () => Array.from(Buffer.from(alpn)),
		close: vi.fn(),
	} as unknown as Connection;

	const incoming = {
		accept: async () => ({
			alpn: async () => Array.from(Buffer.from(alpn)),
			connect: async () => connection,
		}),
	} as unknown as Incoming;

	return { incoming, connection };
}

test('Advertises registered ALPNs and routes connections by ALPN', async () => {
	const queue: Incoming[] = [];
	const waiters: Array<(incoming: Incoming | null) => void> = [];

	const push = (incoming: Incoming | null) => {
		const waiter = waiters.shift();

		if (waiter) {
			waiter(incoming);
		} else if (incoming) {
			queue.push(incoming);
		}
	};

	const setAlpns = vi.fn();

	const endpoint = {
		setAlpns,
		acceptNext: vi.fn(
			() =>
				new Promise<Incoming | null>((resolve) => {
					const next = queue.shift();
					if (next) resolve(next);
					else waiters.push(resolve);
				}),
		),
	} as unknown as Endpoint;

	const router = new IrohRouter(endpoint);
	const busHandler = vi.fn();
	const p2pHandler = vi.fn();

	router.register('directus/bus/0', busHandler);
	router.register('directus/p2p/0', p2pHandler);

	expect(router.registeredAlpns()).toEqual(['directus/bus/0', 'directus/p2p/0']);

	expect(setAlpns).toHaveBeenLastCalledWith([
		Array.from(Buffer.from('directus/bus/0')),
		Array.from(Buffer.from('directus/p2p/0')),
	]);

	const busConn = createFakeIncoming('directus/bus/0');
	const p2pConn = createFakeIncoming('directus/p2p/0');
	const unknownConn = createFakeIncoming('unknown/0');

	push(busConn.incoming);
	push(p2pConn.incoming);
	push(unknownConn.incoming);

	await vi.waitFor(() => {
		expect(busHandler).toHaveBeenCalledWith(busConn.connection);
		expect(p2pHandler).toHaveBeenCalledWith(p2pConn.connection);
		expect(unknownConn.connection.close).toHaveBeenCalledWith(1n, expect.any(Array));
	});

	router.unregister('directus/p2p/0');
	expect(router.registeredAlpns()).toEqual(['directus/bus/0']);

	router.stop();
	push(null);
});
