import type { SchemaInspector } from '@directus/schema';
import { createInspector } from '@directus/schema';
import type { Knex } from 'knex';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getSchema } from './get-schema.js';

vi.mock('@directus/env', () => ({
	useEnv: vi.fn().mockReturnValue({ DB_EXCLUDE_TABLES: [] }),
}));

vi.mock('@directus/schema', () => ({
	createInspector: vi.fn(),
}));

vi.mock('../database/index.js', () => ({
	default: vi.fn(),
}));

vi.mock('../logger/index.js', () => ({
	useLogger: vi.fn().mockReturnValue({ trace: vi.fn(), warn: vi.fn() }),
}));

vi.mock('../services/relations.js', () => ({
	RelationsService: vi.fn().mockImplementation(() => ({
		readAll: vi.fn().mockResolvedValue([]),
	})),
}));

vi.mock('./get-field-system-rows.js', () => ({
	getSystemFieldRowsWithAuthProviders: vi.fn().mockReturnValue([]),
}));

function column(name: string) {
	return { table_name: 'articles', column_name: name, data_type: 'varchar', is_nullable: true };
}

function fieldRow(field: string, meta: Record<string, unknown> = {}) {
	return { id: 1, collection: 'articles', field, special: null, note: null, validation: null, ...meta };
}

function mockDatabase(fieldRows: Record<string, unknown>[]) {
	return {
		select: vi.fn(() => ({
			from: vi.fn(async (table: string) => (table === 'directus_fields' ? fieldRows : [])),
		})),
	} as unknown as Knex;
}

describe('getSchema', () => {
	beforeEach(() => {
		vi.mocked(createInspector).mockReturnValue({
			overview: vi.fn().mockResolvedValue({
				articles: {
					primary: 'id',
					columns: { id: column('id'), title: column('title') },
				},
			}),
		} as unknown as SchemaInspector);
	});

	describe('field sync targets', () => {
		async function getFields(fieldRows: Record<string, unknown>[]) {
			const schema = await getSchema({ database: mockDatabase(fieldRows), bypassCache: true });

			return schema.collections['articles']!.fields;
		}

		test('parses sync targets from CSV', async () => {
			const fields = await getFields([fieldRow('title', { sync: 'app,admin' })]);

			expect(fields['title']!.sync).toEqual(['app', 'admin']);
		});

		test.each([null, ''])('defaults to an empty array when sync is %j', async (sync) => {
			const fields = await getFields([fieldRow('title', { sync })]);

			expect(fields['title']!.sync).toEqual([]);
		});

		test('defaults to an empty array for columns without field meta', async () => {
			const fields = await getFields([]);

			expect(fields['title']!.sync).toEqual([]);
		});

		test('parses sync targets of alias fields', async () => {
			const fields = await getFields([fieldRow('comments', { special: 'o2m', sync: 'admin' })]);

			expect(fields['comments']!.sync).toEqual(['admin']);
		});
	});
});
