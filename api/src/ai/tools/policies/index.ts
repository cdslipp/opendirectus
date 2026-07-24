import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InvalidPayloadError } from '@directus/errors';
import type { Item } from '@directus/types';
import { isObject, toArray } from '@directus/utils';
import { z } from 'zod';
import { PoliciesService } from '../../../services/policies.js';
import { requireText } from '../../../utils/require-text.js';
import { defineTool } from '../define-tool.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PolicyItemInputSchema = z.object({
	id: z.string().optional(),
	name: z.string().optional(),
	icon: z.union([z.string(), z.null()]).optional(),
	description: z.union([z.string(), z.null()]).optional(),
	ip_access: z.union([z.array(z.string()), z.null()]).optional(),
	enforce_tfa: z.union([z.boolean(), z.null()]).optional(),
	app_access: z.boolean().optional(),
	admin_access: z.boolean().optional(),
});

export const PolicyItemValidateCreateSchema = z.object({
	name: z.string(),
	icon: z.union([z.string(), z.null()]).optional(),
	description: z.union([z.string(), z.null()]).optional(),
	ip_access: z.union([z.array(z.string()), z.null()]).optional(),
	enforce_tfa: z.union([z.boolean(), z.null()]).optional(),
	app_access: z.boolean().optional(),
	admin_access: z.boolean().optional(),
});

export const PolicyItemValidateUpdateSchema = z.object({
	id: z.string(),
	name: z.string().optional(),
	icon: z.union([z.string(), z.null()]).optional(),
	description: z.union([z.string(), z.null()]).optional(),
	ip_access: z.union([z.array(z.string()), z.null()]).optional(),
	enforce_tfa: z.union([z.boolean(), z.null()]).optional(),
	app_access: z.boolean().optional(),
	admin_access: z.boolean().optional(),
});

export const PoliciesValidateSchema = z.discriminatedUnion('action', [
	z.strictObject({
		action: z.literal('create'),
		data: z.array(PolicyItemValidateCreateSchema),
	}),
	z.strictObject({
		action: z.literal('read'),
		keys: z.array(z.string()).optional(),
	}),
	z.strictObject({
		action: z.literal('update'),
		data: z.array(PolicyItemValidateUpdateSchema),
	}),
	z.strictObject({
		action: z.literal('delete'),
		keys: z.array(z.string()),
	}),
]);

export const PoliciesInputSchema = z.object({
	action: z.enum(['create', 'read', 'update', 'delete']).describe('The operation to perform'),
	keys: z.array(z.string()).optional(),
	data: z.array(PolicyItemInputSchema).optional(),
});

export const policies = defineTool<z.infer<typeof PoliciesValidateSchema>>({
	name: 'policies',
	admin: true,
	description: requireText(resolve(__dirname, './prompt.md')),
	annotations: {
		title: 'Directus - Policies',
	},
	inputSchema: PoliciesInputSchema,
	validateSchema: PoliciesValidateSchema,
	endpoint({ data }) {
		if (!isObject(data) || !('id' in data)) {
			return;
		}

		return ['settings', 'policies', data['id'] as string];
	},
	async handler({ args, schema, accountability }) {
		const service = new PoliciesService({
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
