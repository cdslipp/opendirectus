import { useEnv } from '@directus/env';
import type { Endpoint, EndpointAddr } from '@number0/iroh';
import { irohConfigAvailable } from '../utils/iroh-config-available.js';

/** Everything `initIroh` sets up. Present or absent as a unit — never half-built */
interface IrohState {
	endpoint: Endpoint;
	peers: EndpointAddr[];
}

/**
 * Memoization cache for useEndpoint / usePeers
 *
 * @see {@link initIroh}
 */
export const _cache: { iroh: IrohState | undefined } = {
	iroh: undefined,
};

/**
 * Bind the shared iroh endpoint, if iroh is configured.
 *
 * @NOTE this has to be awaited *before* the server's import graph is evaluated, which is why
 * `start.ts` and `cli/run.ts` call it and then import the rest dynamically. `Endpoint.bind` is async
 * while `useBus()` is synchronous and runs at module scope (see `cache.ts` and
 * `services/graphql/schema-cache.ts`), so there is no later point at which an awaited endpoint could
 * be handed to the bus.
 *
 * Safe to call more than once and a no-op when iroh isn't configured.
 */
export const initIroh = async (): Promise<void> => {
	if (_cache.iroh || irohConfigAvailable() === false) return;

	// Loaded only once iroh is known to be configured. `@number0/iroh` is a native addon: requiring
	// it costs ~10MB of RSS and spawns a tokio worker per core, which every Directus process would
	// otherwise pay for a transport it isn't using
	const [{ createEndpoint }, { parsePeers }] = await Promise.all([
		import('./create-endpoint.js'),
		import('./peers.js'),
	]);

	const env = useEnv();

	// Parse before binding so a malformed peer list fails at boot, naming the bad entry, rather than
	// at the first publish
	const peers = parsePeers((env['IROH_PEERS'] as unknown[] | undefined) ?? []);

	_cache.iroh = { endpoint: await createEndpoint(), peers };
};

const useIroh = (): IrohState => {
	if (_cache.iroh === undefined) {
		throw new Error('Iroh endpoint has not been initialized. `initIroh()` must be awaited during startup');
	}

	return _cache.iroh;
};

/**
 * Access the globally shared iroh endpoint
 *
 * @returns Globally shared endpoint
 */
export const useEndpoint = (): Endpoint => useIroh().endpoint;

/**
 * Addresses of the peers allowed on the bus. Doubles as the bus ACL.
 *
 * @returns Allowlisted peer addresses
 */
export const usePeers = (): EndpointAddr[] => useIroh().peers;

/**
 * Close the shared endpoint.
 *
 * @NOTE the bus deliberately does not own the endpoint — it may be shared with other protocols on
 * different ALPNs — so shutdown has to close it explicitly.
 */
export const destroyEndpoint = async (): Promise<void> => {
	const iroh = _cache.iroh;

	if (iroh === undefined) return;

	_cache.iroh = undefined;

	await iroh.endpoint.close();
};
