import { describe, expect, test } from 'vitest';
import { collection, field, schema } from '../test-utils/local-schema.js';
import type { LocalField } from '../types.js';
import { planMigration } from './plan.js';

const title = field('title');

/** Plan a change to the fields of one table. Every table also has the primary key `id`. */
function planFields(before: LocalField[], after: LocalField[]) {
	return planMigration(schema(collection('articles', before)), schema(collection('articles', after)));
}

describe('planMigration', () => {
	test('creates every table in an empty database', () => {
		expect(planMigration(null, schema(collection('articles'), collection('authors')))).toEqual([
			{ kind: 'create_table', collection: 'articles' },
			{ kind: 'create_table', collection: 'authors' },
		]);
	});

	test('plans nothing for the same schema', () => {
		expect(planFields([title], [title])).toEqual([]);
	});

	test('ignores field order and the singleton flag', () => {
		const body = field('body');
		const before = schema(collection('articles', [title, body]));
		const after = schema({ ...collection('articles', [body, title]), singleton: true });

		expect(planMigration(before, after)).toEqual([]);
	});

	test('creates a new collection', () => {
		const before = schema(collection('articles'));
		const after = schema(collection('articles'), collection('authors'));

		expect(planMigration(before, after)).toEqual([{ kind: 'create_table', collection: 'authors' }]);
	});

	test('drops a collection that is gone', () => {
		const before = schema(collection('articles'), collection('authors'));
		const after = schema(collection('articles'));

		expect(planMigration(before, after)).toEqual([{ kind: 'drop_table', collection: 'authors' }]);
	});

	test.each([
		['nullable', field('added')],
		['not nullable with a default', field('added', { nullable: false, default: 'x' })],
		['not nullable with a falsy default', field('added', { type: 'integer', nullable: false, default: 0 })],
		['not nullable with an empty string default', field('added', { nullable: false, default: '' })],
		['not nullable with a false default', field('added', { type: 'boolean', nullable: false, default: false })],
	])('adds a column for a new field that is %s', (_label, added) => {
		expect(planFields([], [added])).toEqual([{ kind: 'add_column', collection: 'articles', field: 'added' }]);
	});

	test('adds one column per new field', () => {
		expect(planFields([], [field('body'), title])).toEqual([
			{ kind: 'add_column', collection: 'articles', field: 'body' },
			{ kind: 'add_column', collection: 'articles', field: 'title' },
		]);
	});

	test.each([
		['not nullable without a default', field('added', { nullable: false })],
		['a primary key', field('added', { nullable: false, primary: true, default: 'x' })],
	])('recreates the table for a new field that is %s', (_label, added) => {
		expect(planFields([], [added])).toEqual([
			{
				kind: 'recreate_table',
				collection: 'articles',
				reason: 'new field "added" cannot be added to an existing table',
			},
		]);
	});

	test('recreates the table for a removed field', () => {
		expect(planFields([title], [])).toEqual([
			{ kind: 'recreate_table', collection: 'articles', reason: 'field "title" was removed' },
		]);
	});

	test.each<[string, Partial<LocalField>]>([
		['type', { type: 'text' }],
		['nullable', { nullable: false }],
		['primary', { primary: true }],
		['default', { default: 'x' }],
		['references', { references: { collection: 'authors', field: 'id' } }],
	])('recreates the table when %s changes', (property, change) => {
		expect(planFields([title], [{ ...title, ...change }])).toEqual([
			{ kind: 'recreate_table', collection: 'articles', reason: `field "title" changed ${property}` },
		]);
	});

	test('recreates the table when a reference points somewhere else', () => {
		const before = field('author', { references: { collection: 'authors', field: 'id' } });
		const after = field('author', { references: { collection: 'users', field: 'id' } });

		expect(planFields([before], [after])).toEqual([
			{ kind: 'recreate_table', collection: 'articles', reason: 'field "author" changed references' },
		]);
	});

	test('recreates the table when the primary key changes', () => {
		const before = schema(collection('articles', [title]));
		const after = schema({ ...collection('articles', [title]), primary: 'title' });

		expect(planMigration(before, after)).toEqual([
			{ kind: 'recreate_table', collection: 'articles', reason: 'primary key changed from "id" to "title"' },
		]);
	});

	test('plans a single recreate that lists every reason, even with addable fields', () => {
		const before = [title, field('body')];
		const after = [{ ...title, nullable: false }, field('summary')];

		expect(planFields(before, after)).toEqual([
			{
				kind: 'recreate_table',
				collection: 'articles',
				reason: 'field "body" was removed; field "title" changed nullable',
			},
		]);
	});

	test('orders steps by collection name', () => {
		const before = schema(collection('d', [title]), collection('b'), collection('c'));
		const after = schema(collection('c', [title]), collection('d'), collection('a'));

		expect(planMigration(before, after).map((step) => `${step.kind} ${step.collection}`)).toEqual([
			'create_table a',
			'drop_table b',
			'add_column c',
			'recreate_table d',
		]);
	});
});
