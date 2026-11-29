import type { Type } from '@directus/types';
import { describe, expect, test } from 'vitest';
import { projectSchema, readSyncTargets, TARGET_PATTERN } from './project.js';
import { blogSnapshot, collection, field, m2o, snapshot } from './test-utils/snapshot.js';

function pk(collectionName: string, type: Type = 'integer') {
	return field(collectionName, 'id', type, { primary: true, autoIncrement: type === 'integer' });
}

describe('projectSchema', () => {
	test('projects the blog for target app', () => {
		const { schema, issues } = projectSchema(blogSnapshot(), 'app');

		expect(issues).toEqual([]);

		expect(schema).toEqual({
			version: 1,
			target: 'app',
			collections: [
				{
					collection: 'articles',
					primary: 'id',
					singleton: false,
					fields: [
						{ field: 'id', type: 'integer', nullable: false, primary: true, default: null, references: null },
						{
							field: 'author',
							type: 'integer',
							nullable: true,
							primary: false,
							default: null,
							references: { collection: 'authors', field: 'id' },
						},
						{
							field: 'date_created',
							type: 'timestamp',
							nullable: true,
							primary: false,
							default: null,
							references: null,
						},
						{
							field: 'published_on',
							type: 'dateTime',
							nullable: true,
							primary: false,
							default: null,
							references: null,
						},
						{ field: 'title', type: 'string', nullable: false, primary: false, default: 'Untitled', references: null },
					],
				},
				{
					collection: 'authors',
					primary: 'id',
					singleton: false,
					fields: [
						{ field: 'id', type: 'integer', nullable: false, primary: true, default: null, references: null },
						{ field: 'name', type: 'string', nullable: false, primary: false, default: null, references: null },
					],
				},
				{
					collection: 'settings',
					primary: 'id',
					singleton: true,
					fields: [
						{ field: 'id', type: 'integer', nullable: false, primary: true, default: null, references: null },
						{
							field: 'maintenance',
							type: 'boolean',
							nullable: false,
							primary: false,
							default: false,
							references: null,
						},
						{
							field: 'site_name',
							type: 'string',
							nullable: true,
							primary: false,
							default: "Acme's site",
							references: null,
						},
					],
				},
			],
		});
	});

	test('a different target gets its own columns', () => {
		const { schema, issues } = projectSchema(blogSnapshot(), 'admin');

		expect(issues).toEqual([]);
		expect(schema.target).toBe('admin');

		expect(schema.collections.map((c) => [c.collection, c.fields.map((f) => f.field)])).toEqual([
			['articles', ['id', 'author', 'title']],
			['authors', ['id', 'email', 'name']],
		]);
	});

	describe('rule 1: a collection is in the target iff one of its fields is flagged', () => {
		test('collections without flagged fields are left out', () => {
			const { schema } = projectSchema(blogSnapshot(), 'app');
			expect(schema.collections.map((c) => c.collection)).not.toContain('internal_reports');
		});

		test('an unknown target yields an empty schema', () => {
			expect(projectSchema(blogSnapshot(), 'kiosk')).toEqual({
				schema: { version: 1, target: 'kiosk', collections: [] },
				issues: [],
			});
		});

		test('a flagged primary key alone includes the collection', () => {
			const input = snapshot({
				collections: [collection('tags')],
				fields: [field('tags', 'id', 'string', { primary: true, sync: ['app'] })],
			});

			const { schema } = projectSchema(input, 'app');

			expect(schema.collections).toEqual([
				{
					collection: 'tags',
					primary: 'id',
					singleton: false,
					fields: [{ field: 'id', type: 'string', nullable: false, primary: true, default: null, references: null }],
				},
			]);
		});

		test('rejects invalid target names', () => {
			expect(() => projectSchema(blogSnapshot(), 'App')).toThrow(/Invalid target/);
			expect(() => projectSchema(blogSnapshot(), '')).toThrow(/Invalid target/);
		});
	});

	describe('rule 2: the primary key is always included', () => {
		test('an unflagged primary key is included and never nullable', () => {
			const input = snapshot({
				collections: [collection('pages')],
				fields: [field('pages', 'slug', 'string', { sync: ['app'] }), pk('pages', 'uuid')],
			});

			const [pages] = projectSchema(input, 'app').schema.collections;

			expect(pages?.primary).toBe('id');

			expect(pages?.fields[0]).toEqual({
				field: 'id',
				type: 'uuid',
				nullable: false,
				primary: true,
				default: null,
				references: null,
			});
		});

		test('a primary key with a non-standard name is still first', () => {
			const input = snapshot({
				collections: [collection('countries')],
				fields: [
					field('countries', 'name', 'string', { sync: ['app'] }),
					field('countries', 'code', 'string', { primary: true }),
					field('countries', 'area', 'float', { sync: ['app'] }),
				],
			});

			const [countries] = projectSchema(input, 'app').schema.collections;

			expect(countries?.primary).toBe('code');
			expect(countries?.fields.map((f) => f.field)).toEqual(['code', 'area', 'name']);
		});

		test('a collection without a primary key is an error', () => {
			const input = snapshot({
				collections: [collection('navigation', { folder: true })],
				fields: [field('navigation', 'links', 'alias', { sync: ['app'] })],
			});

			expect(projectSchema(input, 'app')).toEqual({
				schema: { version: 1, target: 'app', collections: [] },
				issues: [
					{
						level: 'error',
						collection: 'navigation',
						message: 'Collection has no primary key, so it cannot be synced',
					},
				],
			});
		});
	});

	describe('rule 3: fields without a column are skipped', () => {
		test.each(['alias', 'unknown'] as const)('a flagged %s field is skipped with a warning', (type) => {
			const input = snapshot({
				collections: [collection('articles')],
				fields: [
					pk('articles'),
					field('articles', 'title', 'string', { sync: ['app'] }),
					field('articles', 'extra', type, { sync: ['app'] }),
				],
			});

			const { schema, issues } = projectSchema(input, 'app');

			expect(schema.collections[0]?.fields.map((f) => f.field)).toEqual(['id', 'title']);

			expect(issues).toEqual([
				{
					level: 'warning',
					collection: 'articles',
					field: 'extra',
					message: `Field of type "${type}" has no column and is skipped`,
				},
			]);
		});

		test('an unflagged alias field is skipped silently', () => {
			const input = snapshot({
				collections: [collection('authors')],
				fields: [
					pk('authors'),
					field('authors', 'name', 'string', { sync: ['app'] }),
					field('authors', 'articles', 'alias'),
				],
			});

			expect(projectSchema(input, 'app').issues).toEqual([]);
		});
	});

	describe('rule 4: hash fields and directus_ collections are never included', () => {
		test('a flagged hash field is dropped with an error', () => {
			const input = snapshot({
				collections: [collection('members')],
				fields: [
					pk('members'),
					field('members', 'name', 'string', { sync: ['app'] }),
					field('members', 'password', 'hash', { sync: ['app'] }),
				],
			});

			const { schema, issues } = projectSchema(input, 'app');

			expect(schema.collections[0]?.fields.map((f) => f.field)).toEqual(['id', 'name']);

			expect(issues).toEqual([
				{ level: 'error', collection: 'members', field: 'password', message: 'Hash fields are never synced' },
			]);
		});

		test('flagged fields in a directus_ collection are errors and the collection is left out', () => {
			const input = snapshot({
				fields: [
					field('directus_users', 'id', 'uuid', { primary: true }),
					field('directus_users', 'email', 'string', { sync: ['app'] }),
					field('directus_users', 'first_name', 'string', { sync: ['app'] }),
				],
			});

			expect(projectSchema(input, 'app')).toEqual({
				schema: { version: 1, target: 'app', collections: [] },
				issues: [
					{
						level: 'error',
						collection: 'directus_users',
						field: 'email',
						message: 'System collections are never synced',
					},
					{
						level: 'error',
						collection: 'directus_users',
						field: 'first_name',
						message: 'System collections are never synced',
					},
				],
			});
		});
	});

	describe('rule 5: many-to-one fields', () => {
		test('references the related primary key when the related collection is in the target', () => {
			const { schema } = projectSchema(blogSnapshot(), 'app');
			const author = schema.collections[0]?.fields.find((f) => f.field === 'author');

			expect(author?.references).toEqual({ collection: 'authors', field: 'id' });
		});

		test('uses the related collection primary key name', () => {
			const input = snapshot({
				collections: [collection('cities'), collection('countries')],
				fields: [
					pk('cities'),
					field('cities', 'country', 'string', { sync: ['app'] }),
					field('countries', 'code', 'string', { primary: true, sync: ['app'] }),
				],
				relations: [m2o('cities', 'country', 'countries')],
			});

			const [cities] = projectSchema(input, 'app').schema.collections;

			expect(cities?.fields[1]?.references).toEqual({ collection: 'countries', field: 'code' });
		});

		test('stays a bare value with a warning when the related collection is not in the target', () => {
			const input = snapshot({
				collections: [collection('articles'), collection('categories')],
				fields: [
					pk('articles'),
					field('articles', 'category', 'integer', { sync: ['app'] }),
					field('articles', 'cover', 'uuid', { sync: ['app'] }),
					pk('categories'),
					field('categories', 'name', 'string'),
				],
				relations: [m2o('articles', 'category', 'categories'), m2o('articles', 'cover', 'directus_files')],
			});

			const { schema, issues } = projectSchema(input, 'app');
			const fields = schema.collections[0]?.fields ?? [];

			expect(fields.map((f) => [f.field, f.references])).toEqual([
				['id', null],
				['category', null],
				['cover', null],
			]);

			expect(issues).toEqual([
				{
					level: 'warning',
					collection: 'articles',
					field: 'category',
					message: 'Related collection "categories" is not in target "app", so the column has no reference',
				},
				{
					level: 'warning',
					collection: 'articles',
					field: 'cover',
					message: 'Related collection "directus_files" is not in target "app", so the column has no reference',
				},
			]);
		});

		test('a relation without a related collection (m2a) is a plain column', () => {
			const input = snapshot({
				collections: [collection('blocks')],
				fields: [pk('blocks'), field('blocks', 'item', 'string', { sync: ['app'] })],
				relations: [{ ...m2o('blocks', 'item', 'x'), related_collection: null }],
			});

			const { schema, issues } = projectSchema(input, 'app');

			expect(issues).toEqual([]);
			expect(schema.collections[0]?.fields[1]?.references).toBeNull();
		});
	});

	describe('rule 6: deterministic ordering', () => {
		test('output does not depend on the order of collections, fields or relations', () => {
			const original = blogSnapshot();

			const shuffled = {
				...original,
				collections: [...original.collections].reverse(),
				fields: [...original.fields].reverse(),
				relations: [...original.relations].reverse(),
			};

			expect(projectSchema(shuffled, 'app')).toEqual(projectSchema(original, 'app'));
		});

		test('sorts by code unit, not locale', () => {
			const input = snapshot({
				fields: [
					field('b_items', 'id', 'integer', { primary: true, sync: ['app'] }),
					field('B_items', 'id', 'integer', { primary: true, sync: ['app'] }),
					field('a_items', 'id', 'integer', { primary: true, sync: ['app'] }),
					field('a_items', 'zeta', 'string', { sync: ['app'] }),
					field('a_items', 'Alpha', 'string', { sync: ['app'] }),
					field('a_items', 'alpha', 'string', { sync: ['app'] }),
				],
			});

			const { schema } = projectSchema(input, 'app');

			expect(schema.collections.map((c) => c.collection)).toEqual(['B_items', 'a_items', 'b_items']);
			expect(schema.collections[1]?.fields.map((f) => f.field)).toEqual(['id', 'Alpha', 'alpha', 'zeta']);
		});
	});

	describe('rule 7: singletons', () => {
		test('a singleton is a table like any other, flagged as singleton', () => {
			const settings = projectSchema(blogSnapshot(), 'app').schema.collections.find((c) => c.collection === 'settings');

			expect(settings?.singleton).toBe(true);
			expect(settings?.fields.map((f) => f.field)).toEqual(['id', 'maintenance', 'site_name']);
		});
	});

	describe('sync target names', () => {
		test('a field with an invalid sync target is still projected and warns about the invalid name once', () => {
			const input = snapshot({
				collections: [collection('articles')],
				fields: [pk('articles'), field('articles', 'title', 'string', { sync: ['app', 'App '] })],
			});

			const { schema, issues } = projectSchema(input, 'app');

			expect(schema.collections[0]?.fields.map((f) => f.field)).toEqual(['id', 'title']);

			expect(issues).toEqual([
				{
					level: 'warning',
					collection: 'articles',
					field: 'title',
					message: `Invalid sync target "App ": target names must match ${TARGET_PATTERN}, so it never matches any target`,
				},
			]);
		});
	});

	describe('defaults', () => {
		test.each([
			['a string literal', 'string', 'draft', 'draft'],
			['an empty string', 'string', '', ''],
			['a number', 'integer', 42, 42],
			['a float', 'float', 1.5, 1.5],
			['a boolean', 'boolean', true, true],
			['a decimal string', 'decimal', '9.99', '9.99'],
			['no default', 'string', null, null],
			['CURRENT_TIMESTAMP', 'timestamp', 'CURRENT_TIMESTAMP', null],
			['current_date in lower case', 'date', 'current_date', null],
			['now()', 'dateTime', 'now()', null],
			['gen_random_uuid()', 'uuid', 'gen_random_uuid()', null],
			['AUTO_INCREMENT', 'integer', 'AUTO_INCREMENT', null],
			['a string that looks like a call but has spaces', 'string', 'hello (world)', 'hello (world)'],
		] as const)('%s', (_label, type, input, expected) => {
			const value = snapshot({
				fields: [pk('things'), field('things', 'value', type, { sync: ['app'], default: input })],
			});

			expect(projectSchema(value, 'app').schema.collections[0]?.fields[1]?.default).toBe(expected);
		});

		test('an auto-increment column has no default', () => {
			const input = snapshot({
				fields: [field('things', 'id', 'integer', { primary: true, autoIncrement: true, default: 1, sync: ['app'] })],
			});

			expect(projectSchema(input, 'app').schema.collections[0]?.fields[0]?.default).toBeNull();
		});
	});

	test('keeps every column type as the Directus type', () => {
		const types: Type[] = [
			'string',
			'text',
			'uuid',
			'integer',
			'bigInteger',
			'float',
			'decimal',
			'boolean',
			'date',
			'time',
			'dateTime',
			'timestamp',
			'json',
			'csv',
			'geometry',
			'geometry.Point',
			'geometry.LineString',
			'geometry.Polygon',
			'geometry.MultiPoint',
			'geometry.MultiLineString',
			'geometry.MultiPolygon',
			'binary',
		];

		const input = snapshot({
			fields: [pk('kitchen_sink'), ...types.map((type) => field('kitchen_sink', `f_${type}`, type, { sync: ['app'] }))],
		});

		const fields = projectSchema(input, 'app').schema.collections[0]?.fields ?? [];

		expect(Object.fromEntries(fields.map((f) => [f.field, f.type]))).toEqual({
			id: 'integer',
			...Object.fromEntries(types.map((type) => [`f_${type}`, type])),
		});
	});
});

describe('readSyncTargets', () => {
	test('reads an array', () => {
		expect(readSyncTargets(field('a', 'b', 'string', { sync: ['app', 'admin'] }))).toEqual(['app', 'admin']);
	});

	test('treats null and a missing meta.sync as no targets', () => {
		expect(readSyncTargets(field('a', 'b', 'string', { sync: null }))).toEqual([]);

		const withoutSync = field('a', 'b', 'string');
		delete (withoutSync.meta as { sync?: unknown }).sync;
		expect(readSyncTargets(withoutSync)).toEqual([]);

		expect(readSyncTargets({ ...withoutSync, meta: null as never })).toEqual([]);
	});

	test('accepts a raw CSV string', () => {
		const raw = field('a', 'b', 'string');
		Object.assign(raw.meta, { sync: 'app, admin' });

		expect(readSyncTargets(raw)).toEqual(['app', 'admin']);
	});
});
