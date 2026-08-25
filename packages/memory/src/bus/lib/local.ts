import type { BusConfigLocal } from '../types/config.js';
import { BusChannels } from './channels.js';

/**
 * Message bus backed by local memory. Only intended for single-process instances — a message
 * published here never leaves the process.
 */
export class BusLocal extends BusChannels {
	constructor(_config: Omit<BusConfigLocal, 'type'>) {
		super();
	}

	async publish<T = unknown>(channel: string, payload: T): Promise<void> {
		this.emit(this.channelKey(channel), payload);
	}
}
