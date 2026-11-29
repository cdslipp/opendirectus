import { hashSchema } from '@directus/local-first';
import type { Snapshot, SnapshotField } from '@directus/types';
import { describe, expect, test } from 'vitest';
import { buildProjection } from './projection.js';

function field(collection: string, name: string, sync: string[] | null, primary = false): SnapshotField {
	return {
		collection,
		field: name,
		type: primary ? 'integer' : 'string',
		meta: { collection, field: name, sync },
		schema: { is_primary_key: primary, is_nullable: !primary, default_value: null, has_auto_increment: primary },
	} as unknown as SnapshotField;
}

function snapshot(fields: SnapshotField[]): Snapshot {
	return { version: 1, directus: '0.0.0', vendor: 'sqlite', collections: [], fields, systemFields: [], relations: [] };
}

const fields = [
	field('articles', 'id', null, true),
	field('articles', 'title', ['admin']),
	field('articles', 'secret', null),
	field('authors', 'id', null, true),
	field('authors', 'name', ['admin', 'app']),
	field('drafts', 'id', null, true),
	field('drafts', 'body', ['app']),
];

describe('buildProjection', () => {
	test('exports exactly public collections that are in the target, with projected fields only', async () => {
		const result = await buildProjection(snapshot(fields), 'admin', ['articles', 'drafts']);

		expect(result.schema.target).toBe('admin');
		expect(result.schema.collections.map((c) => c.collection)).toEqual(['articles']);
		expect([...result.fields]).toEqual([['articles', ['id', 'title']]]);
		expect(result.hash).toBe(await hashSchema(result.schema));
	});

	test('warns for a public collection with no fields synced to the target', async () => {
		const result = await buildProjection(snapshot(fields), 'admin', ['articles', 'drafts']);

		expect(result.issues).toEqual([
			{
				level: 'warning',
				collection: 'drafts',
				message: 'Collection is in P2P_PUBLIC_COLLECTIONS but has no fields synced to "admin", so it is not exported',
			},
		]);
	});

	test('drops references to collections that are not exported', async () => {
		const withRelation = snapshot([...fields, field('articles', 'author', ['admin'])]);

		withRelation.relations = [
			{ collection: 'articles', field: 'author', related_collection: 'authors' },
		] as unknown as Snapshot['relations'];

		const author = (result: Awaited<ReturnType<typeof buildProjection>>) =>
			result.schema.collections[0]!.fields.find((f) => f.field === 'author')!.references;

		const both = await buildProjection(withRelation, 'admin', ['articles', 'authors']);
		expect(author(both)).toEqual({ collection: 'authors', field: 'id' });

		const articlesOnly = await buildProjection(withRelation, 'admin', ['articles']);
		expect(author(articlesOnly)).toBeNull();
		expect(articlesOnly.hash).toBe(await hashSchema(articlesOnly.schema));
	});

	test('is deterministic under field reordering', async () => {
		const a = await buildProjection(snapshot(fields), 'admin', ['articles', 'authors']);
		const b = await buildProjection(snapshot([...fields].reverse()), 'admin', ['authors', 'articles']);

		expect(b.schema).toEqual(a.schema);
		expect(b.hash).toBe(a.hash);
		expect([...b.fields.keys()]).toEqual(['articles', 'authors']);
	});
});
