import type { LocalCollection, LocalField, LocalSchema } from '../types.js';

/** A nullable string field, unless overridden. */
export function field(name: string, overrides: Partial<LocalField> = {}): LocalField {
	return {
		field: name,
		type: 'string',
		nullable: true,
		primary: false,
		default: null,
		references: null,
		...overrides,
	};
}

/** A collection with the integer primary key `id`, followed by `fields`. */
export function collection(name: string, fields: LocalField[] = []): LocalCollection {
	const id = field('id', { type: 'integer', nullable: false, primary: true });

	return { collection: name, primary: 'id', singleton: false, fields: [id, ...fields] };
}

export function schema(...collections: LocalCollection[]): LocalSchema {
	return { version: 1, target: 'app', collections };
}
