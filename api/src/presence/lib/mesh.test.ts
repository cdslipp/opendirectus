import { describe, expect, test, vi } from 'vitest';
import { encodeFrame } from '../../p2p/lib/framing.js';
import { encodeHeartbeat } from './heartbeat.js';
import { PresenceMesh, type PresenceMeshOptions } from './mesh.js';

const id = (value: string) => ({ toString: () => value });
const addr = (value: string) => ({ id: () => id(value) }) as any;

/** An incoming connection that delivers the given frames, then reads as closed */
const incoming = (peer: string, frames: number[][]) => {
	const bytes = frames.flat();
	let offset = 0;

	const recv = {
		readExact: async (size: number) => {
			if (offset + size > bytes.length) throw new Error('connection closed');
			return bytes.slice(offset, (offset += size));
		},
	};

	return { remoteId: () => id(peer), acceptUni: vi.fn(async () => recv), close: vi.fn() } as any;
};

const createMesh = (overrides: Partial<PresenceMeshOptions> = {}) =>
	new PresenceMesh({
		endpoint: { id: () => id('self'), connect: vi.fn() } as any,
		peers: [addr('peer-a'), addr('self')],
		alpn: 'directus/presence/0',
		interval: 3000,
		snapshot: async () => [],
		onHeartbeat: vi.fn(),
		onPeerGone: vi.fn(),
		...overrides,
	});

describe('PresenceMesh', () => {
	test('refuses a peer that is not in PRESENCE_PEERS', async () => {
		const onHeartbeat = vi.fn();
		const mesh = createMesh({ onHeartbeat });
		const connection = incoming('stranger', [encodeHeartbeat([], 3000)]);

		await mesh.handleConnection(connection);

		expect(connection.close).toHaveBeenCalledWith(1n, expect.any(Array));
		expect(connection.acceptUni).not.toHaveBeenCalled();
		expect(onHeartbeat).not.toHaveBeenCalled();
	});

	test('passes an allowed peer its heartbeats, then reports it gone when it disconnects', async () => {
		const onHeartbeat = vi.fn();
		const onPeerGone = vi.fn();
		const mesh = createMesh({ onHeartbeat, onPeerGone });

		await mesh.handleConnection(incoming('peer-a', [encodeHeartbeat([], 3000), encodeHeartbeat([], 3000)]));

		expect(onHeartbeat).toHaveBeenCalledTimes(2);
		expect(onHeartbeat).toHaveBeenCalledWith('peer-a', { type: 'heartbeat', version: 1, interval: 3000, rooms: [] });
		expect(onPeerGone).toHaveBeenCalledWith('peer-a');
	});

	test('drops a peer that sends something other than a heartbeat', async () => {
		const onHeartbeat = vi.fn();
		const onPeerGone = vi.fn();
		const mesh = createMesh({ onHeartbeat, onPeerGone });

		await mesh.handleConnection(incoming('peer-a', [encodeFrame({ type: 'hello' })]));

		expect(onHeartbeat).not.toHaveBeenCalled();
		expect(onPeerGone).toHaveBeenCalledWith('peer-a');
	});

	test('dials allowed peers, not itself, and sends them heartbeats', async () => {
		const send = { writeAll: vi.fn(async () => {}) };
		const connection = { openUni: async () => send, closed: () => new Promise(() => {}), close: vi.fn() };
		const connect = vi.fn(async () => connection);

		const rooms = [{ collection: 'shows', item: 1, version: null, members: [] }];
		const mesh = createMesh({ endpoint: { id: () => id('self'), connect } as any, snapshot: async () => rooms });

		mesh.start();
		await vi.waitFor(() => expect(mesh.connectedPeers()).toEqual(['peer-a']));

		expect(connect).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(send.writeAll).toHaveBeenCalledWith(encodeHeartbeat(rooms, 3000)));

		await mesh.stop();
	});
});
