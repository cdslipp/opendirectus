import { describe, expect, test, vi } from 'vitest';
import { heartbeatTtl, type RemoteMember, RemoteMembers } from './remote-members.js';

const INTERVAL = 3000;

const member = (overrides: Partial<RemoteMember> = {}): RemoteMember => ({
	connection: 'node-a:c1',
	node: 'node-a',
	user: 'u1',
	name: 'Ada',
	color: 'blue',
	field: null,
	...overrides,
});

describe('RemoteMembers', () => {
	test('reports members per room across peers', () => {
		const remote = new RemoteMembers();

		remote.set('node-a', new Map([['room', [member()]]]), heartbeatTtl(INTERVAL));
		remote.set('node-b', new Map([['room', [member({ connection: 'node-b:c2', node: 'node-b' })]]]), 1000);

		expect(remote.forRoom('room').map((m) => m.connection)).toEqual(['node-a:c1', 'node-b:c2']);
		expect(remote.forRoom('other')).toEqual([]);
	});

	test('keeps a peer through two missed heartbeats and drops it after three', () => {
		const remote = new RemoteMembers();

		remote.set('node-a', new Map([['room', [member()]]]), heartbeatTtl(INTERVAL), 0);

		remote.expire(2 * INTERVAL + 100);
		expect(remote.forRoom('room')).toHaveLength(1);

		remote.expire(3 * INTERVAL + INTERVAL / 2);
		expect(remote.forRoom('room')).toEqual([]);
	});

	test('a heartbeat replaces what the peer reported before', () => {
		const remote = new RemoteMembers();
		const listener = vi.fn();
		remote.onChange(listener);

		remote.set('node-a', new Map([['room', [member()]]]), 1000);
		remote.set('node-a', new Map([['other', [member()]]]), 1000);

		expect(remote.forRoom('room')).toEqual([]);
		expect(listener).toHaveBeenLastCalledWith('other', [], [member()]);
		expect(listener).toHaveBeenCalledWith('room', [member()], []);
	});

	test('notifies only rooms that changed', () => {
		const remote = new RemoteMembers();
		const listener = vi.fn();

		remote.set('node-a', new Map([['room', [member()]]]), 1000);
		remote.onChange(listener);
		remote.set('node-a', new Map([['room', [member()]]]), 1000);

		expect(listener).not.toHaveBeenCalled();

		remote.set('node-a', new Map([['room', [member({ field: 'title' })]]]), 1000);

		expect(listener).toHaveBeenCalledWith('room', [member()], [member({ field: 'title' })]);
	});

	test('drop forgets a peer', () => {
		const remote = new RemoteMembers();

		remote.set('node-a', new Map([['room', [member()]]]), 1000);
		remote.drop('node-a');

		expect(remote.forRoom('room')).toEqual([]);
	});
});
