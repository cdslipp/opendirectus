import { withNamespace } from '../../utils/index.js';
import type { Bus, MessageHandler } from '../types/class.js';

/**
 * Channel bookkeeping shared by every `Bus` implementation.
 *
 * All three transports keep the same local registry of channel → callbacks, namespace channel names
 * identically, and dispatch to callbacks the same way. Only two things differ: how a published
 * message reaches other nodes, and whether subscribing has to tell a remote system about it.
 * Subclasses supply the first through `publish`, and the second — if they need it at all — through
 * `onFirstSubscribe` / `onLastUnsubscribe`.
 */
export abstract class BusChannels implements Bus {
	protected handlers: Record<string, Set<MessageHandler<any>>>;

	/** Prefix applied to channel names, or undefined to use them as-is */
	protected namespace: string | undefined;

	constructor(namespace?: string) {
		this.namespace = namespace;
		this.handlers = {};
	}

	abstract publish<T = unknown>(channel: string, payload: T): Promise<void>;

	async subscribe<T = unknown>(channel: string, callback: MessageHandler<T>): Promise<void> {
		const namespaced = this.channelKey(channel);

		const existingSet = this.handlers[namespaced];

		if (existingSet === undefined) {
			const set = new Set<MessageHandler<T>>();
			set.add(callback);
			this.handlers[namespaced] = set;

			await this.onFirstSubscribe(namespaced);
		} else {
			existingSet.add(callback);
		}
	}

	async unsubscribe<T = unknown>(channel: string, callback: MessageHandler<T>): Promise<void> {
		const namespaced = this.channelKey(channel);

		const set = this.handlers[namespaced];

		if (set === undefined) {
			return;
		}

		set.delete(callback);

		if (set.size === 0) {
			delete this.handlers[namespaced];

			await this.onLastUnsubscribe(namespaced);
		}
	}

	/**
	 * The internal key for a channel, which is also the name it travels under on the wire
	 */
	protected channelKey(channel: string): string {
		return this.namespace === undefined ? channel : withNamespace(channel, this.namespace);
	}

	/**
	 * Call every callback registered on a channel.
	 *
	 * @NOTE this method expects the namespaced channel name
	 *
	 * Errors thrown by a callback are swallowed. This might feel a little odd, but it's consistent
	 * with event listeners in general — you don't expect the event to crash if the handler has an
	 * error — and for the networked transports it also keeps one bad handler from tearing down the
	 * connection the message arrived on.
	 */
	protected emit(namespaced: string, payload: unknown): void {
		this.handlers[namespaced]?.forEach((callback) => {
			try {
				callback(payload);
			} catch {
				// Do nothing..
			}
		});
	}

	/**
	 * Drop every registered handler.
	 *
	 * Enough on its own for a transport that opens no connection of its own; the networked ones
	 * override this and close what they opened first.
	 */
	async destroy(): Promise<void> {
		this.handlers = {};
	}

	/** Called when a channel gains its first subscriber, for transports that register interest */
	protected async onFirstSubscribe(_namespaced: string): Promise<void> {}

	/** Called when a channel loses its last subscriber */
	protected async onLastUnsubscribe(_namespaced: string): Promise<void> {}
}
