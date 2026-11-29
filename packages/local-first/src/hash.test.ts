import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { canonicalJson, hashSchema } from './hash.js';
import { projectSchema } from './project.js';
import { blogSnapshot } from './test-utils/snapshot.js';

describe('canonicalJson', () => {
	test('sorts object keys recursively and drops whitespace', () => {
		expect(canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } })).toBe(
			'{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}',
		);
	});

	test('keeps array order', () => {
		expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
	});

	test('drops undefined properties', () => {
		expect(canonicalJson({ a: undefined, b: 2 })).toBe('{"b":2}');
	});

	test('serializes objects with toJSON as their toJSON result', () => {
		const date = new Date('2026-11-28T12:00:00.000Z');

		expect(canonicalJson({ at: date })).toBe('{"at":"2026-11-28T12:00:00.000Z"}');
		expect(canonicalJson({ toJSON: () => ({ b: 1, a: 2 }) })).toBe('{"a":2,"b":1}');
	});

	test('serializes bigint as a string', () => {
		expect(canonicalJson({ big: 9007199254740993n })).toBe('{"big":"9007199254740993"}');
	});

	test('serializes primitives like JSON.stringify', () => {
		expect(canonicalJson('a"b')).toBe('"a\\"b"');
		expect(canonicalJson(1.5)).toBe('1.5');
		expect(canonicalJson(null)).toBe('null');
	});
});

describe('hashSchema', () => {
	test('is the hex SHA-256 of the canonical JSON', async () => {
		const { schema } = projectSchema(blogSnapshot(), 'app');
		const expected = createHash('sha256').update(canonicalJson(schema)).digest('hex');

		expect(await hashSchema(schema)).toBe(expected);
		expect(expected).toMatch(/^[0-9a-f]{64}$/);
	});

	test('ignores key order', async () => {
		expect(await hashSchema({ collections: [], target: 'app', version: 1 })).toBe(
			await hashSchema({ version: 1, target: 'app', collections: [] }),
		);
	});

	test('changes when the schema changes', async () => {
		const app = projectSchema(blogSnapshot(), 'app').schema;
		const admin = projectSchema(blogSnapshot(), 'admin').schema;

		expect(await hashSchema(app)).not.toBe(await hashSchema(admin));
	});
});
