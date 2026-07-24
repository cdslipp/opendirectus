import type { Accountability, SchemaOverview } from '@directus/types';
import { afterEach, beforeEach, describe, expect, type MockedFunction, test, vi } from 'vitest';
import { AccessService } from '../../../services/access.js';
import { access } from './index.js';

vi.mock('../../../services/access.js');

describe('access tool', () => {
	const mockSchema = { collections: {}, fields: {}, relations: {} } as unknown as SchemaOverview;
	const mockAccountability = { user: 'test-user', admin: true } as Accountability;

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('access operations', () => {
		let mockAccessService: {
			createMany: MockedFunction<any>;
			readMany: MockedFunction<any>;
			readByQuery: MockedFunction<any>;
			updateBatch: MockedFunction<any>;
			deleteMany: MockedFunction<any>;
		};

		beforeEach(() => {
			mockAccessService = {
				createMany: vi.fn(),
				readMany: vi.fn(),
				readByQuery: vi.fn(),
				updateBatch: vi.fn(),
				deleteMany: vi.fn(),
			};

			vi.mocked(AccessService).mockImplementation(() => mockAccessService as unknown as AccessService);
		});

		describe('CREATE action', () => {
			test('should create access rows', async () => {
				const data = [{ policy: 'policy-1', role: 'role-1' }];

				mockAccessService.createMany.mockResolvedValue(['access-1']);
				mockAccessService.readMany.mockResolvedValue(data);

				const result = await access.handler({
					args: { action: 'create', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(AccessService).toHaveBeenCalledWith({ schema: mockSchema, accountability: mockAccountability });
				expect(mockAccessService.createMany).toHaveBeenCalledWith(data);
				expect(mockAccessService.readMany).toHaveBeenCalledWith(['access-1']);
				expect(result).toEqual({ type: 'text', data });
			});
		});

		describe('READ action', () => {
			test('should read access rows by keys', async () => {
				const keys = ['access-1', 'access-2'];
				const expected = [{ id: 'access-1' }, { id: 'access-2' }];
				mockAccessService.readMany.mockResolvedValue(expected);

				const result = await access.handler({
					args: { action: 'read', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockAccessService.readMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: expected });
			});

			test('should read access rows by query when no keys', async () => {
				const expected = [{ id: 'access-1' }];
				mockAccessService.readByQuery.mockResolvedValue(expected);

				const result = await access.handler({
					args: { action: 'read' },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockAccessService.readByQuery).toHaveBeenCalled();
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('UPDATE action', () => {
			test('should update access rows', async () => {
				const data = [{ id: 'access-1', sort: 2 }];
				const expected = [{ id: 'access-1', sort: 2 }];

				mockAccessService.updateBatch.mockResolvedValue(['access-1']);
				mockAccessService.readMany.mockResolvedValue(expected);

				const result = await access.handler({
					args: { action: 'update', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockAccessService.updateBatch).toHaveBeenCalledWith(data);
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('DELETE action', () => {
			test('should delete access rows', async () => {
				const keys = ['access-1', 'access-2'];
				mockAccessService.deleteMany.mockResolvedValue(keys);

				const result = await access.handler({
					args: { action: 'delete', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockAccessService.deleteMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: keys });
			});
		});
	});

	describe('error handling', () => {
		test('should throw error for invalid action', async () => {
			await expect(
				access.handler({
					args: { action: 'invalid' as any },
					schema: mockSchema,
					accountability: mockAccountability,
				}),
			).rejects.toThrow('Invalid action.');
		});
	});

	describe('tool configuration', () => {
		test('should have correct tool name', () => {
			expect(access.name).toBe('access');
		});

		test('should be admin tool', () => {
			expect(access.admin).toBe(true);
		});

		test('should have description', () => {
			expect(access.description).toBeDefined();
		});

		test('should have input and validation schemas', () => {
			expect(access.inputSchema).toBeDefined();
			expect(access.validateSchema).toBeDefined();
		});
	});
});
