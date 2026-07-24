import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InvalidPayloadError } from '@directus/errors';
import type { Item } from '@directus/types';
import { toArray } from '@directus/utils';
import { z } from 'zod';
import { PermissionsService } from '../../../services/permissions.js';
import { requireText } from '../../../utils/require-text.js';
import { defineTool } from '../define-tool.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PermissionActionEnum = z.enum(['create', 'read', 'update', 'delete', 'share']);

export const PermissionItemInputSchema = z.object({
	id: z.number().optional(),
	policy: z.union([z.string(), z.null()]).optional(),
	collection: z.string().optional(),
	action: PermissionActionEnum.optional(),
	permissions: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	validation: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	presets: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	fields: z.union([z.array(z.string()), z.null()]).optional(),
});

export const PermissionItemValidateCreateSchema = z.object({
	policy: z.union([z.string(), z.null()]),
	collection: z.string(),
	action: PermissionActionEnum,
	permissions: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	validation: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	presets: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	fields: z.union([z.array(z.string()), z.null()]).optional(),
});

export const PermissionItemValidateUpdateSchema = z.object({
	id: z.number(),
	policy: z.union([z.string(), z.null()]).optional(),
	collection: z.string().optional(),
	action: PermissionActionEnum.optional(),
	permissions: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	validation: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	presets: z.union([z.record(z.string(), z.any()), z.null()]).optional(),
	fields: z.union([z.array(z.string()), z.null()]).optional(),
});

export const PermissionsValidateSchema = z.discriminatedUnion('action', [
	z.strictObject({
		action: z.literal('create'),
		data: z.array(PermissionItemValidateCreateSchema),
	}),
	z.strictObject({
		action: z.literal('read'),
		keys: z.array(z.number()).optional(),
	}),
	z.strictObject({
		action: z.literal('update'),
		data: z.array(PermissionItemValidateUpdateSchema),
	}),
	z.strictObject({
		action: z.literal('delete'),
		keys: z.array(z.number()),
	}),
]);

export const PermissionsInputSchema = z.object({
	action: z.enum(['create', 'read', 'update', 'delete']).describe('The operation to perform'),
	keys: z.array(z.number()).optional(),
	data: z.array(PermissionItemInputSchema).optional(),
});

export const permissions = defineTool<z.infer<typeof PermissionsValidateSchema>>({
	name: 'permissions',
	admin: true,
	description: requireText(resolve(__dirname, './prompt.md')),
	annotations: {
		title: 'Directus - Permissions',
	},
	inputSchema: PermissionsInputSchema,
	validateSchema: PermissionsValidateSchema,
	async handler({ args, schema, accountability }) {
		const service = new PermissionsService({
			schema,
			accountability,
		});

		if (args.action === 'create') {
			const savedKeys = await service.createMany(toArray(args.data) as Partial<Item>[]);

			const result = await service.readMany(savedKeys);

			return {
				type: 'text',
				data: result || null,
			};
		}

		if (args.action === 'read') {
			let result = null;

			if (args.keys) {
				result = await service.readMany(args.keys);
			} else {
				result = await service.readByQuery({});
			}

			return {
				type: 'text',
				data: result || null,
			};
		}

		if (args.action === 'update') {
			const updatedKeys = await service.updateBatch(toArray(args.data) as Partial<Item>[]);

			const result = await service.readMany(updatedKeys);

			return {
				type: 'text',
				data: result || null,
			};
		}

		if (args.action === 'delete') {
			const deletedKeys = await service.deleteMany(args.keys);

			return {
				type: 'text',
				data: deletedKeys,
			};
		}

		throw new InvalidPayloadError({ reason: 'Invalid action.' });
	},
});
