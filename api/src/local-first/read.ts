/** What the local-first read endpoints (`changes`, `rows`) share. */
import { ErrorCode, InvalidQueryError, isDirectusError } from '@directus/errors';
import { TARGET_PATTERN } from '@directus/local-first';
import type { Accountability, Item, PrimaryKey, SchemaOverview } from '@directus/types';
import getDatabase from '../database/index.js';
import { validateAccess } from '../permissions/modules/validate-access/validate-access.js';
import { ItemsService } from '../services/items.js';
import { useTargetProjections } from './projection.js';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

export interface ReadContext {
	accountability: Accountability | null;
	schema: SchemaOverview;
}

export const targetProjections = useTargetProjections();

export function assertTarget(target: string): void {
	if (TARGET_PATTERN.test(target) === false) {
		throw new InvalidQueryError({ reason: `Target "${target}" must match ${TARGET_PATTERN}` });
	}
}

export function parseInteger(name: string, value: unknown, min: number): number | undefined {
	if (value === undefined || value === '') return undefined;

	const number = Number(value);

	if (Number.isSafeInteger(number) === false || number < min) {
		throw new InvalidQueryError({ reason: `"${name}" must be an integer of at least ${min}` });
	}

	return number;
}

/** The page size of a `limit` query parameter. */
export function parseLimit(value: unknown): number {
	return Math.min(parseInteger('limit', value, 1) ?? DEFAULT_LIMIT, MAX_LIMIT);
}

/** The rows among `keys` that the user may read, with the fields they may read. */
export async function readReadable(collection: string, keys: PrimaryKey[], context: ReadContext): Promise<Item[]> {
	const service = new ItemsService(collection, { ...context, knex: getDatabase() });

	// `*` returns only the fields the user may read; asking for a field by name could be refused
	return service.readMany(keys, { fields: ['*'] }).catch((error) => {
		if (isDirectusError(error, ErrorCode.Forbidden)) return [];
		throw error;
	});
}

/** Only the projected fields of a row; one the user can't read is `null`. */
export function projectItem(fields: string[], row: Item): Record<string, unknown> {
	return Object.fromEntries(fields.map((field) => [field, field in row ? row[field] : null]));
}

/** Whether any read permission applies to the collection, for some of its rows at least. */
export async function canRead(collection: string, { accountability, schema }: ReadContext): Promise<boolean> {
	if (accountability === null) return true;

	try {
		await validateAccess({ accountability, action: 'read', collection }, { schema, knex: getDatabase() });
		return true;
	} catch (error) {
		if (isDirectusError(error, ErrorCode.Forbidden)) return false;
		throw error;
	}
}
