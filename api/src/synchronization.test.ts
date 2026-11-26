import { useEnv } from '@directus/env';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from './database/index.js';
import { down, up } from './database/migrations/20261126A-add-synchronization.js';
import { irohConfigAvailable } from './iroh/index.js';
import {
	getSynchronizationManager,
	resetSynchronizationManager,
	SynchronizationManagerDatabase,
} from './synchronization.js';

vi.mock('@directus/env', () => ({ useEnv: vi.fn(() => ({})) }));
vi.mock('./database/index.js', () => ({ default: vi.fn() }));
vi.mock('./iroh/index.js', () => ({ irohConfigAvailable: vi.fn(() => false) }));

describe('SynchronizationManagerDatabase', () => {
	let db: Knex;
	let manager: SynchronizationManagerDatabase;

	beforeEach(async () => {
		vi.clearAllMocks();
		vi.mocked(useEnv).mockReturnValue({} as any);

		db = knex({
			client: 'sqlite3',
			connection: { filename: ':memory:' },
			useNullAsDefault: true,
		});

		await up(db);
		manager = new SynchronizationManagerDatabase(db, 'test-sync');
	});

	afterEach(async () => {
		await down(db);
		await db.destroy();
	});

	test('Round-trips set, get, exists, and delete', async () => {
		expect(await manager.exists('job')).toBe(false);
		expect(await manager.get('job')).toBeNull();

		await manager.set('job', 'running');
		expect(await manager.exists('job')).toBe(true);
		expect(await manager.get('job')).toBe('running');

		await manager.set('job', 42);
		expect(await manager.get('job')).toBe('42');

		await manager.delete('job');
		expect(await manager.exists('job')).toBe(false);
		expect(await manager.get('job')).toBeNull();
	});

	test('setGreaterThan advances only when the new value is strictly greater', async () => {
		expect(await manager.setGreaterThan('clock:a', 1000)).toBe(true);
		expect(await manager.setGreaterThan('clock:a', 1000)).toBe(false);
		expect(await manager.setGreaterThan('clock:a', 999)).toBe(false);
		expect(await manager.setGreaterThan('clock:a', 1001)).toBe(true);
		expect(await manager.get('clock:a')).toBe('1001');
	});

	test('setGreaterThan awards exactly one winner under concurrent contenders', async () => {
		const contenders = Array.from({ length: 10 }, () => new SynchronizationManagerDatabase(db, 'test-sync'));

		const firstRound = await Promise.all(contenders.map((m) => m.setGreaterThan('clock:shared', 5000)));
		expect(firstRound.filter(Boolean)).toHaveLength(1);

		const secondRound = await Promise.all(contenders.map((m) => m.setGreaterThan('clock:shared', 6000)));
		expect(secondRound.filter(Boolean)).toHaveLength(1);

		// Replaying the same tick wins nobody
		const replayRound = await Promise.all(contenders.map((m) => m.setGreaterThan('clock:shared', 6000)));
		expect(replayRound.filter(Boolean)).toHaveLength(0);
	});
});

describe('getSynchronizationManager selection', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetSynchronizationManager();
		vi.mocked(useEnv).mockReturnValue({} as any);
		vi.mocked(irohConfigAvailable).mockReturnValue(false);
		vi.mocked(getDatabase).mockReturnValue({} as any);
	});

	afterEach(() => {
		resetSynchronizationManager();
	});

	test('Uses database store when SYNCHRONIZATION_STORE=database', () => {
		vi.mocked(useEnv).mockReturnValue({ SYNCHRONIZATION_STORE: 'database' } as any);

		expect(getSynchronizationManager()).toBeInstanceOf(SynchronizationManagerDatabase);
	});

	test('Defaults to database store when iroh is configured and SYNCHRONIZATION_STORE is unset', () => {
		vi.mocked(irohConfigAvailable).mockReturnValue(true);

		expect(getSynchronizationManager()).toBeInstanceOf(SynchronizationManagerDatabase);
	});

	test('Respects explicit SYNCHRONIZATION_STORE=memory even when iroh is configured', () => {
		vi.mocked(irohConfigAvailable).mockReturnValue(true);
		vi.mocked(useEnv).mockReturnValue({ SYNCHRONIZATION_STORE: 'memory' } as any);

		expect(getSynchronizationManager()).not.toBeInstanceOf(SynchronizationManagerDatabase);
	});
});
