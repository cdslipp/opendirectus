import type { Accountability, SchemaOverview } from '@directus/types';
import { afterEach, beforeEach, describe, expect, type MockedFunction, test, vi } from 'vitest';
import { PoliciesService } from '../../../services/policies.js';
import { policies } from './index.js';

vi.mock('../../../services/policies.js');

describe('policies tool', () => {
	const mockSchema = { collections: {}, fields: {}, relations: {} } as unknown as SchemaOverview;
	const mockAccountability = { user: 'test-user', admin: true } as Accountability;

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('policy operations', () => {
		let mockPoliciesService: {
			createMany: MockedFunction<any>;
			readMany: MockedFunction<any>;
			readByQuery: MockedFunction<any>;
			updateBatch: MockedFunction<any>;
			deleteMany: MockedFunction<any>;
		};

		beforeEach(() => {
			mockPoliciesService = {
				createMany: vi.fn(),
				readMany: vi.fn(),
				readByQuery: vi.fn(),
				updateBatch: vi.fn(),
				deleteMany: vi.fn(),
			};

			vi.mocked(PoliciesService).mockImplementation(() => mockPoliciesService as unknown as PoliciesService);
		});

		describe('CREATE action', () => {
			test('should create policies', async () => {
				const data = [{ name: 'Editor', app_access: true, admin_access: false }];

				mockPoliciesService.createMany.mockResolvedValue(['policy-1']);
				mockPoliciesService.readMany.mockResolvedValue(data);

				const result = await policies.handler({
					args: { action: 'create', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(PoliciesService).toHaveBeenCalledWith({ schema: mockSchema, accountability: mockAccountability });
				expect(mockPoliciesService.createMany).toHaveBeenCalledWith(data);
				expect(mockPoliciesService.readMany).toHaveBeenCalledWith(['policy-1']);
				expect(result).toEqual({ type: 'text', data });
			});
		});

		describe('READ action', () => {
			test('should read policies by keys', async () => {
				const keys = ['policy-1', 'policy-2'];
				const expected = [{ id: 'policy-1' }, { id: 'policy-2' }];
				mockPoliciesService.readMany.mockResolvedValue(expected);

				const result = await policies.handler({
					args: { action: 'read', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPoliciesService.readMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: expected });
			});

			test('should read policies by query when no keys', async () => {
				const expected = [{ id: 'policy-1' }];
				mockPoliciesService.readByQuery.mockResolvedValue(expected);

				const result = await policies.handler({
					args: { action: 'read' },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPoliciesService.readByQuery).toHaveBeenCalled();
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('UPDATE action', () => {
			test('should update policies', async () => {
				const data = [{ id: 'policy-1', name: 'Senior Editor' }];
				const expected = [{ id: 'policy-1', name: 'Senior Editor' }];

				mockPoliciesService.updateBatch.mockResolvedValue(['policy-1']);
				mockPoliciesService.readMany.mockResolvedValue(expected);

				const result = await policies.handler({
					args: { action: 'update', data },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPoliciesService.updateBatch).toHaveBeenCalledWith(data);
				expect(result).toEqual({ type: 'text', data: expected });
			});
		});

		describe('DELETE action', () => {
			test('should delete policies', async () => {
				const keys = ['policy-1', 'policy-2'];
				mockPoliciesService.deleteMany.mockResolvedValue(keys);

				const result = await policies.handler({
					args: { action: 'delete', keys },
					schema: mockSchema,
					accountability: mockAccountability,
				});

				expect(mockPoliciesService.deleteMany).toHaveBeenCalledWith(keys);
				expect(result).toEqual({ type: 'text', data: keys });
			});
		});
	});

	describe('error handling', () => {
		test('should throw error for invalid action', async () => {
			await expect(
				policies.handler({
					args: { action: 'invalid' as any },
					schema: mockSchema,
					accountability: mockAccountability,
				}),
			).rejects.toThrow('Invalid action.');
		});
	});

	describe('tool configuration', () => {
		test('should have correct tool name', () => {
			expect(policies.name).toBe('policies');
		});

		test('should be admin tool', () => {
			expect(policies.admin).toBe(true);
		});

		test('should have description', () => {
			expect(policies.description).toBeDefined();
		});

		test('should have input and validation schemas', () => {
			expect(policies.inputSchema).toBeDefined();
			expect(policies.validateSchema).toBeDefined();
		});
	});
});
