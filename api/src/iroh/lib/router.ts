import type { Connection, Endpoint, Incoming } from '@number0/iroh';

export type AlpnHandler = (connection: Connection) => void | Promise<void>;

const CLOSE_UNKNOWN_ALPN = 1n;
const RETRY_DELAY_MS = 250;

/**
 * Demultiplexes incoming QUIC connections on a single shared iroh `Endpoint` by negotiated ALPN.
 *
 * This lets multiple protocols (`directus/bus/0`, `directus/p2p/0`, etc.) coexist on one endpoint,
 * one port, and one `EndpointId` without competing for `endpoint.acceptNext()`.
 */
export class IrohRouter {
	private endpoint: Endpoint;
	private handlers = new Map<string, AlpnHandler>();
	private onError: (error: unknown) => void;
	private stopped = false;

	constructor(endpoint: Endpoint, onError: (error: unknown) => void = () => {}) {
		this.endpoint = endpoint;
		this.onError = onError;

		void this.acceptLoop();
	}

	/** Register a handler for the given ALPN and advertise it on the endpoint. */
	register(alpn: string, handler: AlpnHandler): void {
		this.handlers.set(alpn, handler);
		this.syncAlpns();
	}

	/** Remove a previously registered ALPN handler and stop advertising it. */
	unregister(alpn: string): void {
		this.handlers.delete(alpn);
		this.syncAlpns();
	}

	/** Currently registered ALPNs. */
	registeredAlpns(): string[] {
		return [...this.handlers.keys()];
	}

	/** Stop accepting new connections. Does not close the underlying endpoint. */
	stop(): void {
		this.stopped = true;
		this.handlers.clear();
	}

	private syncAlpns(): void {
		if (typeof this.endpoint.setAlpns === 'function') {
			this.endpoint.setAlpns([...this.handlers.keys()].map((alpn) => Array.from(Buffer.from(alpn))));
		}
	}

	private async acceptLoop(): Promise<void> {
		if (typeof this.endpoint.acceptNext !== 'function') return;

		while (this.stopped === false) {
			try {
				const incoming = await this.endpoint.acceptNext();

				if (incoming === null) return;

				void this.dispatch(incoming);
			} catch (error) {
				if (this.stopped === false) {
					this.onError(error);
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
				}
			}
		}
	}

	private async dispatch(incoming: Incoming): Promise<void> {
		try {
			const accepting = await incoming.accept();
			const alpnBytes = await accepting.alpn();
			const alpn = Buffer.from(alpnBytes).toString('utf8');
			const connection = await accepting.connect();

			const handler = this.handlers.get(alpn);

			if (handler === undefined) {
				try {
					connection.close(CLOSE_UNKNOWN_ALPN, Array.from(Buffer.from(`unknown alpn: ${alpn}`)));
				} catch {
					// Already closed
				}

				return;
			}

			await handler(connection);
		} catch (error) {
			if (this.stopped === false) this.onError(error);
		}
	}
}
