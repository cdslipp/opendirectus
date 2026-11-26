import { useEnv } from '@directus/env';
import type { Endpoint, EndpointAddr } from '@number0/iroh';
import { irohConfigAvailable } from '../utils/iroh-config-available.js';
import { IrohRouter } from './router.js';

/** Everything `irohReady` sets up. Present or absent as a unit — never half-built */
export interface IrohState {
	endpoint: Endpoint;
	peers: EndpointAddr[];
	router: IrohRouter;
}

/**
 * Memoization cache for useEndpoint / usePeers
 *
 * `iroh` is set once binding has finished; `pending` is the in-flight bind, so concurrent callers
 * share one endpoint instead of each binding their own.
 *
 * @see {@link irohReady}
 */
export const _cache: { iroh: IrohState | undefined; pending: Promise<IrohState> | undefined } = {
	iroh: undefined,
	pending: undefined,
};

/**
 * Bind the shared iroh endpoint, or join a bind that is already in progress.
 *
 * The bus takes the endpoint as a promise, so nothing has to have awaited this before the import
 * graph loads — `useBus()` can run at module scope in `cache.ts` and the bus comes up once the bind
 * lands. That is what lets `import '@directus/api'` work with iroh configured.
 *
 * @NOTE only call this once iroh is known to be configured; see `initIroh` for the guarded form.
 */
export const irohReady = (): Promise<IrohState> => {
	if (_cache.iroh) return Promise.resolve(_cache.iroh);
	if (_cache.pending) return _cache.pending;

	const pending: Promise<IrohState> = bind().then(
		(state) => {
			// `destroyEndpoint()` may have run while this was binding; don't resurrect the state it cleared
			if (_cache.pending === pending) _cache.iroh = state;
			return state;
		},
		(error) => {
			// Let a later call retry rather than replaying the same failure forever
			if (_cache.pending === pending) _cache.pending = undefined;
			throw error;
		},
	);

	_cache.pending = pending;

	return pending;
};

/**
 * Bind the shared iroh endpoint up front, if iroh is configured.
 *
 * Not required for correctness — the bus waits on {@link irohReady} itself — but `start.ts` and
 * `cli/run.ts` await it so a bad key, malformed peer list or failed bind stops the process at boot
 * with the real error, rather than surfacing later as bus transport warnings.
 *
 * Safe to call more than once and a no-op when iroh isn't configured.
 */
export const initIroh = async (): Promise<void> => {
	if (irohConfigAvailable() === false) return;

	await irohReady();
};

const bind = async (): Promise<IrohState> => {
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

	const endpoint = await createEndpoint();
	const router = new IrohRouter(endpoint);

	return { endpoint, peers, router };
};

const useIroh = (): IrohState => {
	if (_cache.iroh === undefined) {
		throw new Error('Iroh endpoint has not been bound yet. Await `initIroh()` or `irohReady()` first');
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
 * Multi-ALPN router sharing the global iroh endpoint across protocols (`directus/bus/0`,
 * `directus/p2p/0`, etc.).
 */
export const useRouter = (): IrohRouter => useIroh().router;

/**
 * Close the shared endpoint.
 *
 * @NOTE the bus deliberately does not own the endpoint — it may be shared with other protocols on
 * different ALPNs — so shutdown has to close it explicitly.
 */
export const destroyEndpoint = async (): Promise<void> => {
	const pending = _cache.pending;

	_cache.iroh = undefined;
	_cache.pending = undefined;

	if (pending === undefined) return;

	// A bind still in flight has to finish before there is anything to close. A failed one left
	// nothing open
	const iroh = await pending.catch(() => undefined);

	iroh?.router?.stop();
	await iroh?.endpoint.close();
};
