import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InvalidPayloadError } from '@directus/errors';
import type { Item } from '@directus/types';
import { toArray } from '@directus/utils';
import { z } from 'zod';
import { AccessService } from '../../../services/access.js';
import { requireText } from '../../../utils/require-text.js';
import { defineTool } from '../define-tool.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const AccessItemInputSchema = z.object({
	id: z.string().optional(),
	role: z.union([z.string(), z.null()]).optional(),
	user: z.union([z.string(), z.null()]).optional(),
	policy: z.string().optional(),
	sort: z.union([z.number(), z.null()]).optional(),
});

export const AccessItemValidateCreateSchema = z.object({
	role: z.union([z.string(), z.null()]).optional(),
	user: z.union([z.string(), z.null()]).optional(),
	policy: z.string(),
	sort: z.union([z.number(), z.null()]).optional(),
});

export const AccessItemValidateUpdateSchema = z.object({
	id: z.string(),
	role: z.union([z.string(), z.null()]).optional(),
	user: z.union([z.string(), z.null()]).optional(),
	policy: z.string().optional(),
	sort: z.union([z.number(), z.null()]).optional(),
});

export const AccessValidateSchema = z.discriminatedUnion('action', [
	z.strictObject({
		action: z.literal('create'),
		data: z.array(AccessItemValidateCreateSchema),
	}),
	z.strictObject({
		action: z.literal('read'),
		keys: z.array(z.string()).optional(),
	}),
	z.strictObject({
		action: z.literal('update'),
		data: z.array(AccessItemValidateUpdateSchema),
	}),
	z.strictObject({
		action: z.literal('delete'),
		keys: z.array(z.string()),
	}),
]);

export const AccessInputSchema = z.object({
	action: z.enum(['create', 'read', 'update', 'delete']).describe('The operation to perform'),
	keys: z.array(z.string()).optional(),
	data: z.array(AccessItemInputSchema).optional(),
});

export const access = defineTool<z.infer<typeof AccessValidateSchema>>({
	name: 'access',
	admin: true,
	description: requireText(resolve(__dirname, './prompt.md')),
	annotations: {
		title: 'Directus - Access',
	},
	inputSchema: AccessInputSchema,
	validateSchema: AccessValidateSchema,
	async handler({ args, schema, accountability }) {
		const service = new AccessService({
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
