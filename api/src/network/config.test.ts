import { describe, expect, test } from 'vitest';
import { parsePeers } from './config.js';

describe('parsePeers', () => {
	test('reads a JSON array of peers, without trailing slashes on urls', () => {
		expect(parsePeers([{ id: 'b', url: 'http://b.test/', token: 't' }])).toEqual([
			{ id: 'b', url: 'http://b.test', token: 't' },
		]);
	});

	test('reads a comma list of id|url|token', () => {
		expect(parsePeers('b|http://b.test|t1, c|http://c.test:8055|t2')).toEqual([
			{ id: 'b', url: 'http://b.test', token: 't1' },
			{ id: 'c', url: 'http://c.test:8055', token: 't2' },
		]);
	});

	test('nothing configured is no peers', () => {
		expect(parsePeers(undefined)).toEqual([]);
		expect(parsePeers('')).toEqual([]);
	});

	test('refuses a peer without an id, url or token', () => {
		expect(() => parsePeers([{ id: 'b', url: 'http://b.test' }])).toThrow(/"token"/);
		expect(() => parsePeers('b|http://b.test')).toThrow(/"token"/);
		expect(() => parsePeers(42)).toThrow(/NETWORK_PEERS/);
	});
});
