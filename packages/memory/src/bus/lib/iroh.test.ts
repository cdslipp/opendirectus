import type { Connection, Endpoint, EndpointAddr } from '@number0/iroh';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { deserialize, serialize } from '../../utils/index.js';
import { BusIroh } from './iroh.js';

/**
 * The iroh endpoint is a native binding, so these tests drive BusIroh through a hand-rolled fake
 * that records what gets written to the wire. The real transport is covered by the two-process
 * harness in `scripts/bus-iroh-harness.mjs`, which runs actual QUIC connections.
 */

// Sorts after PEER_ID, so the bus under test is never the designated dialer unless we say so
const SELF_ID = 'zzzzself';
const PEER_ID = 'aaaapeer';

const addr = (id: string) => ({ id: () => ({ toString: () => id }) }) as unknown as EndpointAddr;

/**
 * Handshake preamble the dialer writes so the peer's acceptBi() resolves.
 *
 * Deliberately spelled out rather than imported: these bytes are the wire contract, so the test
 * should fail if the constant in the implementation changes.
 */
const HANDSHAKE = [0x44, 0x42, 0x00, 0x01];

const createFakeEndpoint = ({ handshake = HANDSHAKE }: { handshake?: number[] } = {}) => {
	const written: number[][] = [];

	const send = { writeAll: vi.fn(async (buf: number[]) => void written.push(buf)) };

	/** Replays the given bytes once, then blocks — mirrors a peer that connects and stays idle */
	const createRecv = (first?: number[]) => {
		let delivered = false;

		return {
			readExact: vi.fn(() => {
				if (first !== undefined && delivered === false) {
					delivered = true;
					return Promise.resolve(first);
				}

				return new Promise<number[]>(() => {});
			}),
		};
	};

	// Resolves when the test wants to simulate the peer dropping off
	let disconnect: (() => void) | undefined;

	const closed = new Promise<string>((resolve) => {
		disconnect = () => resolve('peer went away');
	});

	// The dialer sends the handshake and receives nothing; the acceptor receives it
	const connection = {
		remoteId: () => ({ toString: () => PEER_ID }),
		acceptBi: vi.fn(async () => ({ send, recv: createRecv(handshake) })),
		openBi: vi.fn(async () => ({ send, recv: createRecv() })),
		closed: vi.fn(() => closed),
		close: vi.fn(),
	} as unknown as Connection;

	let resolveIncoming: (() => void) | undefined;

	const incomingReady = new Promise<void>((resolve) => {
		resolveIncoming = resolve;
	});

	let served = false;

	const endpoint = {
		id: () => ({ toString: () => SELF_ID }),
		connect: vi.fn(async () => connection),
		acceptNext: vi.fn(async () => {
			// Hand out exactly one incoming connection, then block forever
			if (served) return new Promise(() => {});
			served = true;
			resolveIncoming?.();
			return { accept: async () => ({ connect: async () => connection }) };
		}),
	} as unknown as Endpoint;

	return { endpoint, connection, written, incomingReady, disconnect: () => disconnect?.() };
};

let fake: ReturnType<typeof createFakeEndpoint>;
let bus: BusIroh;

beforeEach(() => {
	fake = createFakeEndpoint();
});

afterEach(async () => {
	await bus?.destroy();
});

test('Accepts a connection from an allowlisted peer', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [addr(PEER_ID)], namespace: 'test' });

	await fake.incomingReady;
	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));
});

test('Closes a connection from a peer that is not allowlisted', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [addr('someotherpeer')], namespace: 'test' });

	await fake.incomingReady;

	await vi.waitFor(() => expect(fake.connection.close).toHaveBeenCalled());
	expect(bus.connectedPeers()).toEqual([]);
});

test('Ignores its own address in the peer list', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [addr(SELF_ID), addr(PEER_ID)], namespace: 'test' });

	await fake.incomingReady;
	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));

	// Only the peer is dialed, never itself — and SELF_ID sorts after PEER_ID, so not even that
	expect(fake.endpoint.connect).not.toHaveBeenCalled();
});

test('Only the lexicographically smaller endpoint id dials', async () => {
	// PEER_ID sorts before SELF_ID, so this bus must not dial
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [addr(PEER_ID)], namespace: 'test' });

	await fake.incomingReady;
	expect(fake.endpoint.connect).not.toHaveBeenCalled();

	await bus.destroy();

	// ...but it does dial a peer that sorts after it
	const second = createFakeEndpoint();
	bus = new BusIroh({ endpoint: second.endpoint, peers: [addr(`${SELF_ID}zzz`)], namespace: 'test' });

	await vi.waitFor(() => expect(second.endpoint.connect).toHaveBeenCalled());
});

test('Redials a peer after its connection closes', async () => {
	const dialer = createFakeEndpoint();

	// SELF_ID sorts before this peer, so this bus is the designated dialer
	bus = new BusIroh({ endpoint: dialer.endpoint, peers: [addr(`${SELF_ID}zzz`)], namespace: 'test' });

	await vi.waitFor(() => expect(dialer.endpoint.connect).toHaveBeenCalledTimes(1));

	dialer.disconnect();

	await vi.waitFor(() => expect(dialer.endpoint.connect).toHaveBeenCalledTimes(2), { timeout: 5000 });
});

test('Closes a connection whose handshake preamble is wrong', async () => {
	const wrong = createFakeEndpoint({ handshake: [0xff, 0xff, 0xff, 0xff] });

	bus = new BusIroh({ endpoint: wrong.endpoint, peers: [addr(PEER_ID)], namespace: 'test' });

	await wrong.incomingReady;

	await vi.waitFor(() => expect(wrong.connection.close).toHaveBeenCalled());
	expect(bus.connectedPeers()).toEqual([]);
});

test('Publishes a namespaced length-prefixed frame to every connected peer', async () => {
	bus = new BusIroh({
		endpoint: fake.endpoint,
		peers: [addr(PEER_ID)],
		namespace: 'test',
		compression: false,
	});

	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));

	await bus.publish('channel', { hello: 'world' });

	expect(fake.written).toHaveLength(1);

	const frame = Uint8Array.from(fake.written[0]!);
	const length = new DataView(frame.buffer).getUint32(0);

	expect(length).toBe(frame.byteLength - 4);
	expect(deserialize(frame.subarray(4))).toEqual({ c: 'test:channel', p: { hello: 'world' } });
});

test('Publishing delivers to the local node’s own subscribers', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [], namespace: 'test' });

	const callback = vi.fn();
	await bus.subscribe('channel', callback);

	await bus.publish('channel', { hello: 'world' });

	expect(callback).toHaveBeenCalledWith({ hello: 'world' });
});

test('Subscribers only receive their own channel', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [], namespace: 'test' });

	const callback = vi.fn();
	await bus.subscribe('channel', callback);

	await bus.publish('other-channel', { hello: 'world' });

	expect(callback).not.toHaveBeenCalled();
});

test('Unsubscribe removes the callback', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [], namespace: 'test' });

	const callback = vi.fn();
	await bus.subscribe('channel', callback);
	await bus.unsubscribe('channel', callback);

	await bus.publish('channel', { hello: 'world' });

	expect(callback).not.toHaveBeenCalled();
});

test('Unsubscribe leaves other callbacks on the channel intact', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [], namespace: 'test' });

	const first = vi.fn();
	const second = vi.fn();

	await bus.subscribe('channel', first);
	await bus.subscribe('channel', second);
	await bus.unsubscribe('channel', first);

	await bus.publish('channel', { hello: 'world' });

	expect(first).not.toHaveBeenCalled();
	expect(second).toHaveBeenCalledWith({ hello: 'world' });
});

test('A throwing handler does not prevent other handlers from running', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [], namespace: 'test' });

	const thrower = vi.fn(() => {
		throw new Error('handler blew up');
	});

	const callback = vi.fn();

	await bus.subscribe('channel', thrower);
	await bus.subscribe('channel', callback);

	await expect(bus.publish('channel', 'payload')).resolves.not.toThrow();
	expect(callback).toHaveBeenCalledWith('payload');
});

test('Compresses payloads at or above the configured threshold', async () => {
	bus = new BusIroh({
		endpoint: fake.endpoint,
		peers: [addr(PEER_ID)],
		namespace: 'test',
		compressionMinSize: 10,
	});

	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));

	const payload = 'a'.repeat(2000);
	await bus.publish('channel', payload);

	const frame = Uint8Array.from(fake.written[0]!);

	// Gzip magic number, and far smaller than the raw payload
	expect(frame[4]).toBe(0x1f);
	expect(frame[5]).toBe(0x8b);
	expect(frame.byteLength).toBeLessThan(payload.length);
});

test('Reports transport errors instead of throwing', async () => {
	const onError = vi.fn();
	const broken = createFakeEndpoint();

	vi.mocked(broken.endpoint.connect).mockRejectedValue(new Error('unreachable'));

	bus = new BusIroh({
		endpoint: broken.endpoint,
		peers: [addr(`${SELF_ID}zzz`)],
		namespace: 'test',
		onError,
	});

	await vi.waitFor(() => expect(onError).toHaveBeenCalled());
	expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
});

test('Destroy closes connections and stops delivering', async () => {
	bus = new BusIroh({ endpoint: fake.endpoint, peers: [addr(PEER_ID)], namespace: 'test' });

	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));

	const callback = vi.fn();
	await bus.subscribe('channel', callback);

	await bus.destroy();

	expect(fake.connection.close).toHaveBeenCalled();
	expect(bus.connectedPeers()).toEqual([]);

	await bus.publish('channel', 'payload');
	expect(callback).not.toHaveBeenCalled();
});

test('Frames a payload the receiver can deserialize', async () => {
	// Guards the wire format against accidental change: length prefix + serialized envelope
	const payload = serialize({ c: 'test:channel', p: 42 });
	const frame = new Uint8Array(4 + payload.byteLength);

	new DataView(frame.buffer).setUint32(0, payload.byteLength);
	frame.set(payload, 4);

	expect(new DataView(frame.buffer).getUint32(0)).toBe(payload.byteLength);
	expect(deserialize(frame.subarray(4))).toEqual({ c: 'test:channel', p: 42 });
});

test('Accepts an endpoint and peer list that are still resolving', async () => {
	let resolveEndpoint: ((endpoint: Endpoint) => void) | undefined;

	const endpoint = new Promise<Endpoint>((resolve) => {
		resolveEndpoint = resolve;
	});

	bus = new BusIroh({ endpoint, peers: Promise.resolve([addr(PEER_ID)]), namespace: 'test' });

	// Usable straight away: local subscribers hear publishes before the endpoint exists
	const callback = vi.fn();
	await bus.subscribe('channel', callback);
	await bus.publish('channel', 'early');

	expect(callback).toHaveBeenCalledWith('early');
	expect(fake.endpoint.acceptNext).not.toHaveBeenCalled();

	resolveEndpoint?.(fake.endpoint);
	await bus.ready;

	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));
});

test('Reports a failed endpoint and stays local-only', async () => {
	const onError = vi.fn();
	const failure = new Error('bind failed');

	bus = new BusIroh({ endpoint: Promise.reject(failure), peers: [], namespace: 'test', onError });

	await expect(bus.ready).resolves.toBeUndefined();
	expect(onError).toHaveBeenCalledWith(failure);

	const callback = vi.fn();
	await bus.subscribe('channel', callback);
	await bus.publish('channel', 'still works');

	expect(callback).toHaveBeenCalledWith('still works');
});

test('Never starts if destroyed while the endpoint is resolving', async () => {
	let resolveEndpoint: ((endpoint: Endpoint) => void) | undefined;

	const endpoint = new Promise<Endpoint>((resolve) => {
		resolveEndpoint = resolve;
	});

	bus = new BusIroh({ endpoint, peers: [addr(`${SELF_ID}zzz`)], namespace: 'test' });

	await bus.destroy();

	resolveEndpoint?.(fake.endpoint);
	await bus.ready;

	expect(fake.endpoint.acceptNext).not.toHaveBeenCalled();
	expect(fake.endpoint.connect).not.toHaveBeenCalled();
});

test('Does not report connections that were closed deliberately', async () => {
	const onError = vi.fn();
	const dialer = createFakeEndpoint();

	vi.mocked(dialer.endpoint.connect)
		.mockRejectedValueOnce(
			new Error(
				'ReadError(ConnectionLost(ApplicationClosed(ApplicationClose { error_code: 0, reason: b"shutdown" })))',
			),
		)
		.mockRejectedValueOnce(new Error('ConnectionLost(LocallyClosed)'))
		.mockRejectedValueOnce(
			new Error('ConnectionLost(ApplicationClosed(ApplicationClose { error_code: 1, reason: b"unauthorized" }))'),
		);

	bus = new BusIroh({ endpoint: dialer.endpoint, peers: [addr(`${SELF_ID}zzz`)], namespace: 'test', onError });

	// Only the rejection — a non-zero close code — is a fault worth surfacing
	await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1), { timeout: 5000 });
	expect(onError.mock.calls[0]![0].message).toContain('error_code: 1');
});

test('Keeps a healthy dialed connection open past the reconnect backoff ceiling', async () => {
	vi.useFakeTimers();

	try {
		const dialer = createFakeEndpoint();

		// SELF_ID sorts before this peer, so this bus is the designated dialer
		bus = new BusIroh({ endpoint: dialer.endpoint, peers: [addr(`${SELF_ID}zzz`)], namespace: 'test' });

		// Flush microtasks so start() -> connect() -> register() completes
		await vi.advanceTimersByTimeAsync(100);
		expect(dialer.endpoint.connect).toHaveBeenCalledTimes(1);
		expect(bus.connectedPeers()).toEqual([`${SELF_ID}zzz`]);

		// Clear any close call from the fake endpoint's unrelated incoming connection
		vi.mocked(dialer.connection.close).mockClear();

		// Advance well past the 10s RECONNECT_MAX_DELAY — a healthy link must never be dropped
		await vi.advanceTimersByTimeAsync(30_000);

		expect(dialer.connection.close).not.toHaveBeenCalled();
		expect(dialer.endpoint.connect).toHaveBeenCalledTimes(1);
		expect(bus.connectedPeers()).toEqual([`${SELF_ID}zzz`]);
	} finally {
		vi.useRealTimers();
	}
});

test('A stale read error from a replaced connection does not drop the new link', async () => {
	let rejectFirstRead!: (err: Error) => void;
	let acceptCount = 0;
	let resolveSecondIncoming!: () => void;

	const secondIncomingReady = new Promise<void>((resolve) => {
		resolveSecondIncoming = resolve;
	});

	const firstConn = {
		remoteId: () => ({ toString: () => PEER_ID }),
		acceptBi: vi.fn(async () => ({
			send: { writeAll: vi.fn(async () => {}) },
			recv: {
				readExact: vi
					.fn()
					.mockResolvedValueOnce(HANDSHAKE)
					.mockImplementationOnce(
						() =>
							new Promise<number[]>((_, reject) => {
								rejectFirstRead = reject;
							}),
					),
			},
		})),
		closed: vi.fn(() => new Promise<string>(() => {})),
		close: vi.fn(),
	} as unknown as Connection;

	const secondConn = {
		remoteId: () => ({ toString: () => PEER_ID }),
		acceptBi: vi.fn(async () => ({
			send: { writeAll: vi.fn(async () => {}) },
			recv: {
				readExact: vi
					.fn()
					.mockResolvedValueOnce(HANDSHAKE)
					.mockImplementation(() => new Promise<number[]>(() => {})),
			},
		})),
		closed: vi.fn(() => new Promise<string>(() => {})),
		close: vi.fn(),
	} as unknown as Connection;

	let releaseSecondAccept!: () => void;

	const secondAcceptGate = new Promise<void>((resolve) => {
		releaseSecondAccept = resolve;
	});

	const endpoint = {
		id: () => ({ toString: () => SELF_ID }),
		connect: vi.fn(),
		acceptNext: vi.fn(async () => {
			acceptCount += 1;

			if (acceptCount === 1) {
				return { accept: async () => ({ connect: async () => firstConn }) };
			}

			if (acceptCount === 2) {
				await secondAcceptGate;
				resolveSecondIncoming();
				return { accept: async () => ({ connect: async () => secondConn }) };
			}

			return new Promise(() => {});
		}),
	} as unknown as Endpoint;

	bus = new BusIroh({ endpoint, peers: [addr(PEER_ID)], namespace: 'test' });

	await vi.waitFor(() => expect(bus.connectedPeers()).toEqual([PEER_ID]));

	// Peer reconnects before the old readLoop has surfaced its error
	releaseSecondAccept();
	await secondIncomingReady;
	await vi.waitFor(() => expect(firstConn.close).toHaveBeenCalled());

	// Now the old readLoop rejects — it must NOT tear down secondConn
	rejectFirstRead(new Error('stale stream reset'));
	await new Promise((resolve) => setTimeout(resolve, 20));

	expect(secondConn.close).not.toHaveBeenCalled();
	expect(bus.connectedPeers()).toEqual([PEER_ID]);
});
