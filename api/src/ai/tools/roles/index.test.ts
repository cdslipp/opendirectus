import type { Accountability, SchemaOverview } from '@directus/types';
import { afterEach, beforeEach, describe, expect, type MockedFunction, test, vi } from 'vitest';
import { RolesService } from '../../../services/roles.js';
import { roles } from './index.js';

vi.mock('../../../services/roles.js');

describe('roles tool', () => {
	const mockSchema = { collections: {}, fields: {}, relations: {} } as unknown as SchemaOverview;
	const mockAccountability = { user: 'test-user', admin: true } as Accountability;

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('role operations', () => {
		let mockRolesService: {
			createMany: MockedFunction<any>;
			readMany: MockedFunction<any>;
			readByQuery: MockedFunction<any>;
			updateBatch: MockedFunction<any>;
			deleteMany: MockedFunction<any>;
		};

		beforeEach(() => {
			mockRolesService = {
				createMany: vi.fn(),
				readMany: vi.fn(),
				readByQuery: vi.fn(),
				updateBatch: vi.fn(),
				deleteMany: vi.fn(),
			};

			vi.mocked(RolesService).mockImplementation(() => mockRolesService as unknown as RolesService);
		});

		describe('CREATE action', () => {
			test('should create roles', async () => {
				const data = [{ name: 'Marketing', icon: 'campaign' }];

				mockRolesService.createMany.mockResolvedValue(['role-1']);
				mockRolesService.readMany.mockResolvedValue(data);

				const result = await roles.handler({
					args: { action: 'create', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(RolesService).toHaveBeenCalledWith({ schema: mockSchema, accountability: mockAccountability });
				expect(mockRolesService.createMany).toHaveBeenCalledWith(data);
				expect(mockRolesService.readMany).toHaveBeenCalledWith(['role-1']);
				expect(result).toEqual({ type: 'text', data });
			});
		});

		describe('READ action', () => {
			test('should read roles by keys', async () => {
				const keys = ['role-1', 'role-2'];
				const expected = [{ id: 'role-1' }, { id: 'role-2' }];
				mockRolesService.readMany.mockResolvedValue(expected);

				const result = await roles.handler({
					args: { action: 'read', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockRolesService.readMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: expected });
			});

			test('should read roles by query when no keys', async () => {
				const expected = [{ id: 'role-1' }];
				mockRolesService.readByQuery.mockResolvedValue(expected);

				const result = await roles.handler({
					args: { action: 'read' },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockRolesService.readByQuery).toHaveBeenCalled();
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('UPDATE action', () => {
			test('should update roles', async () => {
				const data = [{ id: 'role-1', name: 'Growth' }];
				const expected = [{ id: 'role-1', name: 'Growth' }];

				mockRolesService.updateBatch.mockResolvedValue(['role-1']);
				mockRolesService.readMany.mockResolvedValue(expected);

				const result = await roles.handler({
					args: { action: 'update', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockRolesService.updateBatch).toHaveBeenCalledWith(data);
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('DELETE action', () => {
			test('should delete roles', async () => {
				const keys = ['role-1', 'role-2'];
				mockRolesService.deleteMany.mockResolvedValue(keys);

				const result = await roles.handler({
					args: { action: 'delete', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockRolesService.deleteMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: keys });
			});
		});
	});

	describe('error handling', () => {
		test('should throw error for invalid action', async () => {
			await expect(
				roles.handler({
					args: { action: 'invalid' as any },
					schema: mockSchema,
					accountability: mockAccountability,
				}),
			).rejects.toThrow('Invalid action.');
		});
	});

	describe('tool configuration', () => {
		test('should have correct tool name', () => {
			expect(roles.name).toBe('roles');
		});

		test('should be admin tool', () => {
			expect(roles.admin).toBe(true);
		});

		test('should have description', () => {
			expect(roles.description).toBeDefined();
		});

		test('should have input and validation schemas', () => {
			expect(roles.inputSchema).toBeDefined();
			expect(roles.validateSchema).toBeDefined();
		});
	});
});
