import { useEnv } from '@directus/env';
import type { Endpoint } from '@number0/iroh';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { irohConfigAvailable } from '../utils/iroh-config-available.js';
import { createEndpoint } from './create-endpoint.js';
import { parsePeers } from './peers.js';
import { _cache, destroyEndpoint, initIroh, irohReady, useEndpoint, usePeers } from './use-endpoint.js';

vi.mock('@directus/env');
vi.mock('../utils/iroh-config-available.js');
vi.mock('./create-endpoint.js');
vi.mock('./peers.js');

let mockEndpoint: Endpoint;

beforeEach(() => {
	mockEndpoint = { close: vi.fn() } as unknown as Endpoint;
	vi.mocked(createEndpoint).mockResolvedValue(mockEndpoint);
	vi.mocked(parsePeers).mockReturnValue([]);
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(useEnv).mockReturnValue({ IROH_PEERS: ['peer-a'] });
});

afterEach(() => {
	vi.clearAllMocks();
	_cache.iroh = undefined;
	_cache.pending = undefined;
});

test('Does nothing when iroh is not configured', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(false);

	await initIroh();

	expect(createEndpoint).not.toHaveBeenCalled();
	expect(_cache.iroh).toBeUndefined();
});

test('Binds the endpoint and parses the peer list', async () => {
	await initIroh();

	expect(parsePeers).toHaveBeenCalledWith(['peer-a']);
	expect(_cache.iroh?.endpoint).toBe(mockEndpoint);
});

test('Treats a missing peer list as empty', async () => {
	vi.mocked(useEnv).mockReturnValue({});

	await initIroh();

	expect(parsePeers).toHaveBeenCalledWith([]);
});

test('Is a no-op once initialized', async () => {
	await initIroh();
	await initIroh();

	expect(createEndpoint).toHaveBeenCalledTimes(1);
});

test('Parses the peer list before binding, so a bad entry fails at boot', async () => {
	vi.mocked(parsePeers).mockImplementation(() => {
		throw new Error('bad peer');
	});

	await expect(initIroh()).rejects.toThrowError('bad peer');
	expect(createEndpoint).not.toHaveBeenCalled();
});

test('useEndpoint returns the bound endpoint', async () => {
	await initIroh();

	expect(useEndpoint()).toBe(mockEndpoint);
});

test('useEndpoint throws when initIroh has not run', () => {
	expect(() => useEndpoint()).toThrowError(/has not been bound yet/);
});

test('usePeers throws when initIroh has not run', () => {
	expect(() => usePeers()).toThrowError(/has not been bound yet/);
});

test('destroyEndpoint closes the endpoint and clears the cache', async () => {
	await initIroh();
	await destroyEndpoint();

	expect(mockEndpoint.close).toHaveBeenCalled();
	expect(_cache.iroh).toBeUndefined();
});

test('destroyEndpoint is safe when nothing was initialized', async () => {
	await expect(destroyEndpoint()).resolves.toBeUndefined();
});

test('Concurrent callers share a single bind', async () => {
	const [a, b] = await Promise.all([irohReady(), irohReady()]);

	expect(a).toBe(b);
	expect(createEndpoint).toHaveBeenCalledTimes(1);
});

test('A failed bind can be retried', async () => {
	vi.mocked(createEndpoint).mockRejectedValueOnce(new Error('address in use'));

	await expect(irohReady()).rejects.toThrowError('address in use');
	await expect(irohReady()).resolves.toMatchObject({ endpoint: mockEndpoint });
});

test('destroyEndpoint waits for a bind in flight and closes what it produced', async () => {
	const pending = irohReady();

	await destroyEndpoint();

	expect(mockEndpoint.close).toHaveBeenCalled();
	expect(_cache.iroh).toBeUndefined();

	// The late-landing bind must not put the closed endpoint back
	await pending;
	expect(_cache.iroh).toBeUndefined();
});
