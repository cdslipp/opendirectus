import { InvalidQueryError } from '@directus/errors';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { decodeCursor, encodeCursor } from './cursor.js';

let secret: string;

vi.mock('../utils/get-secret.js', () => ({ getSecret: () => secret }));

beforeEach(() => {
	secret = 'a-secret-of-at-least-thirty-two-bytes';
});

const key = 'e22f209d-9e85-4ef5-b1fe-7dc09d2b67cf';

describe('cursor', () => {
	test.each([key, 42, 0, '', 'ünïcode / "quoted" ', 'x'.repeat(600)])('round trips the key %j', (value) => {
		const cursor = encodeCursor(value, 'app', 'articles');

		expect(cursor).toMatch(/^[\w-]+$/);
		expect(decodeCursor(cursor, 'app', 'articles')).toBe(value);
	});

	test('shows nothing of the key, not even its length', () => {
		const cursor = encodeCursor('alice@example.com', 'app', 'articles');

		expect(Buffer.from(cursor, 'base64url').toString('latin1')).not.toContain('alice');
		expect(encodeCursor(1, 'app', 'articles')).toHaveLength(cursor.length);
		expect(encodeCursor(1_000_000, 'app', 'articles')).toHaveLength(cursor.length);
	});

	test('differs every time, under a fresh iv', () => {
		expect(encodeCursor(key, 'app', 'articles')).not.toBe(encodeCursor(key, 'app', 'articles'));
	});

	test.each([
		['iv', 0],
		['ciphertext', 20],
		['tag', -1],
	])('rejects a cursor with a tampered %s', (_part, index) => {
		const bytes = Buffer.from(encodeCursor(key, 'app', 'articles'), 'base64url');
		const at = index < 0 ? bytes.length + index : index;
		bytes[at] = bytes[at]! ^ 1;

		expect(() => decodeCursor(bytes.toString('base64url'), 'app', 'articles')).toThrow(InvalidQueryError);
	});

	test('rejects a truncated or extended cursor', () => {
		const cursor = encodeCursor(key, 'app', 'articles');

		for (const changed of [cursor.slice(0, -2), cursor.slice(2), `${cursor}AAAA`, `${cursor}!`, ` ${cursor}`]) {
			expect(() => decodeCursor(changed, 'app', 'articles')).toThrow(InvalidQueryError);
		}
	});

	test('rejects the cursor of another collection or target', () => {
		const cursor = encodeCursor(key, 'app', 'articles');

		expect(() => decodeCursor(cursor, 'app', 'authors')).toThrow(InvalidQueryError);
		expect(() => decodeCursor(cursor, 'admin', 'articles')).toThrow(InvalidQueryError);
	});

	test('rejects the cursor of an instance with another secret', () => {
		const cursor = encodeCursor(key, 'app', 'articles');
		secret = 'another-secret-of-at-least-thirty-two-bytes';

		expect(() => decodeCursor(cursor, 'app', 'articles')).toThrow(InvalidQueryError);
	});

	test.each([[''], ['nope'], [key], ['42'], [42], [['a', 'b']], [undefined]])(
		'rejects what is no cursor: %j',
		(value) => {
			expect(() => decodeCursor(value, 'app', 'articles')).toThrow(/"after" is not a cursor/);
		},
	);
});
