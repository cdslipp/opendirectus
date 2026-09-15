import { EndpointAddr, EndpointTicket, SecretKey } from '@number0/iroh';
import { expect, test } from 'vitest';
import { parsePeers } from './peers.js';

const idOf = () => SecretKey.generate().public();

test('Returns an empty list for no entries', () => {
	expect(parsePeers([])).toEqual([]);
});

test('Parses an endpoint ticket, keeping its direct addresses', () => {
	const id = idOf();
	const ticket = EndpointTicket.fromAddr(new EndpointAddr(id, null, ['127.0.0.1:4242'])).toString();

	const [peer] = parsePeers([ticket]);

	expect(peer!.id().toString()).toBe(id.toString());
	expect(peer!.directAddresses()).toEqual(['127.0.0.1:4242']);
});

test('Parses a bare endpoint id, leaving it to relay discovery', () => {
	const id = idOf();

	const [peer] = parsePeers([id.toString()]);

	expect(peer!.id().toString()).toBe(id.toString());
	expect(peer!.directAddresses()).toEqual([]);
});

test('Parses a mixed list', () => {
	const bare = idOf();
	const ticketed = idOf();
	const ticket = EndpointTicket.fromAddr(new EndpointAddr(ticketed, null, ['10.0.0.1:1234'])).toString();

	const peers = parsePeers([bare.toString(), ticket]);

	expect(peers.map((peer) => peer.id().toString())).toEqual([bare.toString(), ticketed.toString()]);
});

test('Trims surrounding whitespace', () => {
	const id = idOf();

	expect(
		parsePeers([`  ${id.toString()}  `])[0]!
			.id()
			.toString(),
	).toBe(id.toString());
});

test('Throws naming the offending entry when it is neither form', () => {
	expect(() => parsePeers(['not-a-peer'])).toThrowError(
		'IROH_PEERS entry "not-a-peer" is neither an endpoint ticket nor an endpoint id',
	);
});
