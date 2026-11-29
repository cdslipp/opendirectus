import type { Endpoint, EndpointAddr } from '@number0/iroh';
import { beforeEach, expect, test, vi } from 'vitest';
import { useBus } from '../../bus/index.js';
import { redisConfigAvailable } from '../../redis/index.js';
import { irohConfigAvailable } from '../utils/iroh-config-available.js';
import { getIrohHealthCheck } from './health.js';
import { IrohRouter } from './router.js';
import { irohReady } from './use-endpoint.js';

vi.mock('../../bus/index.js');
vi.mock('../../redis/index.js');
vi.mock('../utils/iroh-config-available.js');
vi.mock('./use-endpoint.js');

const fakeEndpoint = (id: string) => ({ id: () => ({ toString: () => id }) }) as unknown as Endpoint;
const fakePeer = (id: string) => ({ id: () => ({ toString: () => id }) }) as unknown as EndpointAddr;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(irohConfigAvailable).mockReturnValue(false);
	vi.mocked(redisConfigAvailable).mockReturnValue(false);
});

test('Returns an empty map when iroh is not configured', async () => {
	expect(await getIrohHealthCheck()).toEqual({});
	expect(irohReady).not.toHaveBeenCalled();
});

test('Returns an empty map when Redis takes precedence over iroh', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(redisConfigAvailable).mockReturnValue(true);

	expect(await getIrohHealthCheck()).toEqual({});
	expect(irohReady).not.toHaveBeenCalled();
});

test('Reports ok when all allowlisted peers (excluding self) are connected', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);

	vi.mocked(irohReady).mockResolvedValue({
		endpoint: fakeEndpoint('self-id'),
		peers: [fakePeer('self-id'), fakePeer('peer-a'), fakePeer('peer-b')],
		router: new IrohRouter(fakeEndpoint('self-id')),
	});

	vi.mocked(useBus).mockReturnValue({ connectedPeers: () => ['peer-a', 'peer-b'] } as any);

	expect(await getIrohHealthCheck()).toEqual({
		'iroh:peers': [
			{
				status: 'ok',
				componentType: 'system',
				observedValue: 2,
				observedUnit: 'peers',
				threshold: 2,
				output: {
					endpointId: 'self-id',
					expected: 2,
					connected: 2,
				},
			},
		],
	});
});

test('Reports warn when some peers are unreachable', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);

	vi.mocked(irohReady).mockResolvedValue({
		endpoint: fakeEndpoint('self-id'),
		peers: [fakePeer('peer-a'), fakePeer('peer-b')],
		router: new IrohRouter(fakeEndpoint('self-id')),
	});

	vi.mocked(useBus).mockReturnValue({ connectedPeers: () => ['peer-a'] } as any);

	expect(await getIrohHealthCheck()).toEqual({
		'iroh:peers': [
			{
				status: 'warn',
				componentType: 'system',
				observedValue: 1,
				observedUnit: 'peers',
				threshold: 2,
				output: {
					endpointId: 'self-id',
					expected: 2,
					connected: 1,
					unreachable: ['peer-b'],
				},
			},
		],
	});
});

test('Reports error when peers are configured but none are connected', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);

	vi.mocked(irohReady).mockResolvedValue({
		endpoint: fakeEndpoint('self-id'),
		peers: [fakePeer('peer-a')],
		router: new IrohRouter(fakeEndpoint('self-id')),
	});

	vi.mocked(useBus).mockReturnValue({ connectedPeers: () => [] } as any);

	const result = await getIrohHealthCheck();

	expect(result['iroh:peers']![0]!.status).toBe('error');

	expect(result['iroh:peers']![0]!.output).toEqual({
		endpointId: 'self-id',
		expected: 1,
		connected: 0,
		unreachable: ['peer-a'],
	});
});

test('Reports error when the endpoint fails to bind', async () => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(irohReady).mockRejectedValue(new Error('bind failed'));

	expect(await getIrohHealthCheck()).toEqual({
		'iroh:peers': [
			{
				status: 'error',
				componentType: 'system',
				output: 'bind failed',
			},
		],
	});
});
