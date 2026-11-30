import { describe, expect, test } from 'vitest';
import { readFrame } from '../../p2p/lib/framing.js';
import type { PresenceRoom } from '../types.js';
import { decodeHeartbeat, encodeHeartbeat } from './heartbeat.js';

const rooms: PresenceRoom[] = [
	{
		collection: 'shows',
		item: 1,
		version: null,
		members: [{ uid: 'c1', user: 'u1', name: 'Ada Lovelace', color: 'blue', field: 'title' }],
	},
];

/** A receive stream over the given bytes */
const recvOf = (bytes: number[]) => {
	let offset = 0;

	return {
		readExact: async (size: number) => bytes.slice(offset, (offset += size)),
	} as any;
};

describe('heartbeat', () => {
	test('round-trips through a length-prefixed frame', async () => {
		const frame = encodeHeartbeat(rooms, 3000);

		expect(new DataView(Uint8Array.from(frame).buffer).getUint32(0)).toBe(frame.length - 4);

		expect(decodeHeartbeat(await readFrame(recvOf(frame)))).toEqual({
			type: 'heartbeat',
			version: 1,
			interval: 3000,
			rooms,
		});
	});

	test('rejects another protocol version', () => {
		expect(() => decodeHeartbeat({ type: 'heartbeat', version: 2, interval: 3000, rooms: [] })).toThrow();
	});

	test('rejects a malformed member', () => {
		const bad = { ...rooms[0], members: [{ ...rooms[0]!.members[0], color: 'chartreuse' }] };

		expect(() => decodeHeartbeat({ type: 'heartbeat', version: 1, interval: 3000, rooms: [bad] })).toThrow();
	});

	test('rejects an interval that would keep members forever', () => {
		expect(() => decodeHeartbeat({ type: 'heartbeat', version: 1, interval: 1e9, rooms: [] })).toThrow();
	});
});
