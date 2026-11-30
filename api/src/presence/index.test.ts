import { useEnv } from '@directus/env';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { getSchema } from '../utils/get-schema.js';
import { getCollabHandler } from '../websocket/handlers/index.js';
import { decodeHeartbeat, encodeHeartbeat } from './lib/heartbeat.js';
import { PresenceMesh, type PresenceMeshOptions } from './lib/mesh.js';
import { startPresence, stopPresence } from './index.js';

vi.mock('@directus/env', () => ({ useEnv: vi.fn(() => ({})) }));
vi.mock('../database/index.js', () => ({ default: vi.fn() }));
vi.mock('../utils/get-schema.js', () => ({ getSchema: vi.fn() }));
vi.mock('../websocket/handlers/index.js', () => ({ getCollabHandler: vi.fn() }));
vi.mock('../websocket/collab/room.js', () => ({ getRoomHash: vi.fn() }));
vi.mock('../logger/index.js', () => ({ useLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('../iroh/lib/peers.js', () => ({ parsePeers: () => [] }));
vi.mock('./lib/mesh.js');

vi.mock('../iroh/index.js', () => ({
	irohConfigAvailable: () => true,
	irohReady: async () => ({ endpoint: {}, router: { register: vi.fn(), unregister: vi.fn() } }),
}));

const users = [
	{ id: 'both', first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' },
	{ id: 'one', first_name: ' ', last_name: 'Hopper', email: 'grace@example.com' },
	{ id: 'email-only', first_name: null, last_name: null, email: 'private@example.com' },
	{ id: 'blank', first_name: '', last_name: '  ', email: 'blank@example.com' },
];

let db: Knex;

beforeEach(async () => {
	vi.mocked(useEnv).mockReturnValue({ PRESENCE_ENABLED: true, PRESENCE_INTERVAL: 60_000 });
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	vi.mocked(getDatabase).mockReturnValue(db);

	await db.schema.createTable('directus_users', (table) => {
		table.string('id');
		table.string('first_name');
		table.string('last_name');
		table.string('email');
	});

	await db('directus_users').insert(users);
});

afterEach(async () => {
	await stopPresence();
	await db.destroy();
});

describe('heartbeat', () => {
	test('names members by first and last name, else "Member", never by email or user id', async () => {
		// A member without a user row, too
		const members = [...users.map((user) => user.id), 'unknown'];

		vi.mocked(getSchema).mockResolvedValue({
			collections: { shows: { fields: { title: { sync: ['app'] } } } },
		} as any);

		vi.mocked(getCollabHandler).mockReturnValue({
			roomManager: {
				rooms: {
					room: {
						collection: 'shows',
						item: '1',
						version: null,
						messenger: { hasClient: () => true },
						getClients: async () =>
							members.map((user) => ({ uid: `client-${user}`, color: 'blue', accountability: { user } })),
						getFocuses: async () => ({}),
					},
				},
			},
		} as any);

		await startPresence();

		const options = vi.mocked(PresenceMesh).mock.calls[0]![0] as PresenceMeshOptions;
		const frame = encodeHeartbeat(await options.snapshot(), 1000);
		// The frame as a peer reads it, after its 4 byte length
		const sent = Buffer.from(frame.slice(4)).toString();
		const heartbeat = decodeHeartbeat(JSON.parse(sent));

		expect(Object.fromEntries(heartbeat.rooms[0]!.members.map((member) => [member.user, member.name]))).toEqual({
			both: 'Ada Lovelace',
			one: 'Hopper',
			'email-only': 'Member',
			blank: 'Member',
			unknown: 'Member',
		});

		expect(sent).not.toContain('@');
	});
});
