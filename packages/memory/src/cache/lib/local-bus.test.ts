import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BusLocal } from '../../bus/index.js';
import { CacheLocalBus } from './local-bus.js';

let bus: BusLocal;
let cache: CacheLocalBus;
let peer: CacheLocalBus;

beforeEach(() => {
	// A single BusLocal stands in for the network: both caches see every message, including their own
	bus = new BusLocal({});

	cache = new CacheLocalBus({ local: { maxKeys: 10 }, bus, channel: 'perms' });
	peer = new CacheLocalBus({ local: { maxKeys: 10 }, bus, channel: 'perms' });

	// Both live in this test process, so give them distinct origins as two nodes would have
	cache.processId = 'node-a';
	peer.processId = 'node-b';
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('constructor', () => {
	test('Subscribes to the configured channel', async () => {
		const subscribe = vi.spyOn(bus, 'subscribe');

		new CacheLocalBus({ local: {}, bus, channel: 'custom' });

		expect(subscribe).toHaveBeenCalledWith('custom', expect.any(Function));
	});
});

describe('get / set / has', () => {
	test('Round-trips through the local store', async () => {
		await cache.set('key', { a: 1 });

		expect(await cache.get('key')).toEqual({ a: 1 });
		expect(await cache.has('key')).toBe(true);
	});

	test('Set does not touch other nodes', async () => {
		const publish = vi.spyOn(bus, 'publish');

		await peer.set('key', 'peer-value');
		await cache.set('key', 'own-value');

		expect(publish).not.toHaveBeenCalled();
		expect(await peer.get('key')).toBe('peer-value');
	});
});

describe('delete', () => {
	test('Removes the key locally and on other nodes', async () => {
		await cache.set('key', 1);
		await peer.set('key', 2);
		await peer.set('other', 3);

		await cache.delete('key');

		expect(await cache.get('key')).toBeUndefined();
		expect(await peer.get('key')).toBeUndefined();
		expect(await peer.get('other')).toBe(3);
	});
});

describe('clear', () => {
	test('Empties the local store and every other node', async () => {
		await cache.set('key', 1);
		await peer.set('key', 2);
		await peer.set('other', 3);

		await cache.clear();

		expect(await cache.get('key')).toBeUndefined();
		expect(await peer.get('key')).toBeUndefined();
		expect(await peer.get('other')).toBeUndefined();
	});

	test('Publishes a clear message tagged with its origin', async () => {
		const publish = vi.spyOn(bus, 'publish');

		await cache.clear();

		expect(publish).toHaveBeenCalledWith('perms', { type: 'clear', origin: 'node-a' });
	});

	test('Ignores its own echoed message', async () => {
		const clear = vi.spyOn(cache.local, 'clear');

		await cache.clear();

		// Once directly — the echo from the bus is dropped
		expect(clear).toHaveBeenCalledTimes(1);
	});

	test('Does not react to messages on other channels', async () => {
		const other = new CacheLocalBus({ local: {}, bus, channel: 'something-else' });
		await peer.set('key', 1);

		await other.clear();

		expect(await peer.get('key')).toBe(1);
	});

	test('clearLocal empties only the local store without publishing on the bus', async () => {
		const publish = vi.spyOn(bus, 'publish');

		await cache.set('key', 1);
		await peer.set('key', 2);

		await cache.clearLocal();

		expect(await cache.get('key')).toBeUndefined();
		expect(await peer.get('key')).toBe(2);
		expect(publish).not.toHaveBeenCalled();
	});
});

describe('locks', () => {
	test('Delegates to the local store', async () => {
		const result = await cache.usingLock('lock', async () => 'done');

		expect(result).toBe('done');
	});
});
