import type { Redis } from 'ioredis';
import {
	bufferToUint8Array,
	compress,
	decompress,
	deserialize,
	isCompressed,
	serialize,
	uint8ArrayToBuffer,
	uint8ArrayToString,
} from '../../utils/index.js';
import type { BusConfigRedis } from '../types/config.js';
import { BusChannels } from './channels.js';

export class BusRedis extends BusChannels {
	private pub: Redis;
	private sub: Redis;
	private compression: boolean;
	private compressionMinSize: number;

	constructor(config: Omit<BusConfigRedis, 'type'>) {
		super(config.namespace);

		this.pub = config.redis;
		this.sub = config.redis.duplicate();
		this.sub.on('messageBuffer', (channel, message) => this.messageBufferHandler(channel, message));
		this.compression = config.compression ?? true;
		this.compressionMinSize = config.compressionMinSize ?? 1000;
	}

	async publish<T = unknown>(channel: string, message: T): Promise<void> {
		let binaryArray = serialize(message);

		if (this.compression === true && binaryArray.byteLength >= this.compressionMinSize) {
			binaryArray = await compress(binaryArray);
		}

		await this.pub.publish(this.channelKey(channel), uint8ArrayToBuffer(binaryArray));
	}

	/**
	 * @NOTE the subscriber connection is created by this class (`config.redis.duplicate()`), so this
	 * class closes it. The publisher connection was handed in by the caller and is left alone.
	 */
	override async destroy(): Promise<void> {
		this.handlers = {};

		await this.sub.quit();
	}

	protected override async onFirstSubscribe(namespaced: string): Promise<void> {
		await this.sub.subscribe(namespaced);
	}

	protected override async onLastUnsubscribe(namespaced: string): Promise<void> {
		await this.sub.unsubscribe(namespaced);
	}

	/**
	 * To avoid adding unnecessary active handles in node, we have 1 listener for all messages from
	 * Redis, and call the individual registered callbacks from the handlers object
	 *
	 * @NOTE this method expects the namespaced channel name
	 *
	 * @param channel The namespaced channel the message was sent in
	 * @param message Buffer of the message value that was sent in the given channel
	 */
	private async messageBufferHandler(channel: Buffer, message: Buffer) {
		const namespaced = uint8ArrayToString(bufferToUint8Array(channel));

		if (namespaced in this.handlers === false) {
			return;
		}

		let binaryArray = bufferToUint8Array(message);

		if (this.compression === true && isCompressed(binaryArray)) {
			binaryArray = await decompress(binaryArray);
		}

		this.emit(namespaced, deserialize(binaryArray));
	}
}
