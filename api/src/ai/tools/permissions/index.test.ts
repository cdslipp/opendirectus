import type { Accountability, SchemaOverview } from '@directus/types';
import { afterEach, beforeEach, describe, expect, type MockedFunction, test, vi } from 'vitest';
import { PermissionsService } from '../../../services/permissions.js';
import { permissions } from './index.js';

vi.mock('../../../services/permissions.js');

describe('permissions tool', () => {
	const mockSchema = { collections: {}, fields: {}, relations: {} } as unknown as SchemaOverview;
	const mockAccountability = { user: 'test-user', admin: true } as Accountability;

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('permission operations', () => {
		let mockPermissionsService: {
			createMany: MockedFunction<any>;
			readMany: MockedFunction<any>;
			readByQuery: MockedFunction<any>;
			updateBatch: MockedFunction<any>;
			deleteMany: MockedFunction<any>;
		};

		beforeEach(() => {
			mockPermissionsService = {
				createMany: vi.fn(),
				readMany: vi.fn(),
				readByQuery: vi.fn(),
				updateBatch: vi.fn(),
				deleteMany: vi.fn(),
			};

			vi.mocked(PermissionsService).mockImplementation(
				() => mockPermissionsService as unknown as PermissionsService,
			);
		});

		describe('CREATE action', () => {
			test('should create permissions', async () => {
				const data = [{ policy: 'policy-1', collection: 'articles', action: 'read' as const, fields: ['*'] }];

				mockPermissionsService.createMany.mockResolvedValue([1]);
				mockPermissionsService.readMany.mockResolvedValue(data);

				const result = await permissions.handler({
					args: { action: 'create', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(PermissionsService).toHaveBeenCalledWith({ schema: mockSchema, accountability: mockAccountability });
				expect(mockPermissionsService.createMany).toHaveBeenCalledWith(data);
				expect(mockPermissionsService.readMany).toHaveBeenCalledWith([1]);
				expect(result).toEqual({ type: 'text', data });
			});
		});

		describe('READ action', () => {
			test('should read permissions by keys', async () => {
				const keys = [1, 2];
				const expected = [{ id: 1 }, { id: 2 }];
				mockPermissionsService.readMany.mockResolvedValue(expected);

				const result = await permissions.handler({
					args: { action: 'read', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPermissionsService.readMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: expected });
			});

			test('should read permissions by query when no keys', async () => {
				const expected = [{ id: 1 }];
				mockPermissionsService.readByQuery.mockResolvedValue(expected);

				const result = await permissions.handler({
					args: { action: 'read' },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPermissionsService.readByQuery).toHaveBeenCalled();
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('UPDATE action', () => {
			test('should update permissions', async () => {
				const data = [{ id: 1, fields: ['title'] }];
				const expected = [{ id: 1, fields: ['title'] }];

				mockPermissionsService.updateBatch.mockResolvedValue([1]);
				mockPermissionsService.readMany.mockResolvedValue(expected);

				const result = await permissions.handler({
					args: { action: 'update', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPermissionsService.updateBatch).toHaveBeenCalledWith(data);
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('DELETE action', () => {
			test('should delete permissions', async () => {
				const keys = [1, 2];
				mockPermissionsService.deleteMany.mockResolvedValue(keys);

				const result = await permissions.handler({
					args: { action: 'delete', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPermissionsService.deleteMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: keys });
			});
		});
	});

	describe('error handling', () => {
		test('should throw error for invalid action', async () => {
			await expect(
				permissions.handler({
					args: { action: 'invalid' as any },
					schema: mockSchema,
					accountability: mockAccountability,
				}),
			).rejects.toThrow('Invalid action.');
		});
	});

	describe('tool configuration', () => {
		test('should have correct tool name', () => {
			expect(permissions.name).toBe('permissions');
		});

		test('should be admin tool', () => {
			expect(permissions.admin).toBe(true);
		});

		test('should have description', () => {
			expect(permissions.description).toBeDefined();
		});

		test('should have input and validation schemas', () => {
			expect(permissions.inputSchema).toBeDefined();
			expect(permissions.validateSchema).toBeDefined();
		});
	});
});
