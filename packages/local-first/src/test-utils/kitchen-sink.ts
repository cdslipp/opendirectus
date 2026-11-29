import type { Type } from '@directus/types';
import type { LocalSchema } from '../types.js';

/** Every Directus type that has a column, once nullable and once not. */
export const COLUMN_TYPES: Type[] = [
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
	'geometry.MultiPolygon',
	'binary',
];

export function kitchenSinkSchema(): LocalSchema {
	return {
		version: 1,
		target: 'app',
		collections: [
			{
				collection: 'kitchen_sink',
				primary: 'id',
				singleton: false,
				fields: [
					{ field: 'id', type: 'uuid', nullable: false, primary: true, default: null, references: null },
					...COLUMN_TYPES.flatMap((type) => [
						{
							field: `${type.replace('.', '_')}_required`,
							type,
							nullable: false,
							primary: false,
							default: null,
							references: null,
						},
						{
							field: `${type.replace('.', '_')}_optional`,
							type,
							nullable: true,
							primary: false,
							default: null,
							references: null,
						},
					]),
				],
			},
		],
	};
}
