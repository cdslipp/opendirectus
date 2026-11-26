import type { BusIroh } from '@directus/memory';
import { useBus } from '../../bus/index.js';
import { redisConfigAvailable } from '../../redis/index.js';
import { irohConfigAvailable } from '../utils/iroh-config-available.js';
import { irohReady } from './use-endpoint.js';

export interface IrohHealthCheck {
	componentType: 'system';
	observedValue?: number | string | boolean;
	observedUnit?: string;
	status: 'ok' | 'warn' | 'error';
	output?: Record<string, unknown> | string;
	threshold?: number;
}

/**
 * Report on the live iroh bus mesh for `/server/health`.
 *
 * Returns an empty map when iroh is not the active bus transport (either unconfigured or shadowed by
 * Redis), so non-iroh deployments never load the native addon or emit iroh health checks.
 */
export async function getIrohHealthCheck(): Promise<Record<string, IrohHealthCheck[]>> {
	if (irohConfigAvailable() === false || redisConfigAvailable()) {
		return {};
	}

	try {
		const { endpoint, peers } = await irohReady();
		const selfId = endpoint.id().toString();

		const expected = peers.map((peer) => peer.id().toString()).filter((id) => id !== selfId);

		const bus = useBus() as Partial<BusIroh>;
		const connected = new Set(bus.connectedPeers?.() ?? []);
		const unreachable = expected.filter((id) => connected.has(id) === false);

		let status: IrohHealthCheck['status'] = 'ok';

		if (expected.length > 0 && connected.size === 0) {
			status = 'error';
		} else if (unreachable.length > 0) {
			status = 'warn';
		}

		return {
			'iroh:peers': [
				{
					status,
					componentType: 'system',
					observedValue: connected.size,
					observedUnit: 'peers',
					threshold: expected.length,
					output: {
						endpointId: selfId,
						expected: expected.length,
						connected: connected.size,
						...(unreachable.length > 0 ? { unreachable } : {}),
					},
				},
			],
		};
	} catch (error) {
		return {
			'iroh:peers': [
				{
					status: 'error',
					componentType: 'system',
					output: error instanceof Error ? error.message : String(error),
				},
			],
		};
	}
}
