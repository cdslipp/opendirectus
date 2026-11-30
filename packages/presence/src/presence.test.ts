import { ClientMessage, COLORS } from '@directus/types';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PRESENCE_COLORS } from './colors.js';
import { createPresence } from './presence.js';
import { FakeSocket, fakeUsers, options, settle, spy } from './test-utils.js';

const join = (collection: string, item: string | number | null, color: string | null = null) => ({
	type: 'collab',
	action: 'join',
	collection,
	item,
	version: null,
	color,
});

const focus = (room: string, field: string | null) => ({ type: 'collab', action: 'focus', room, field });

function init(room: string, item: string | number | null, focuses: Record<string, string> = {}) {
	return {
		type: 'collab',
		action: 'init',
		room,
		collection: 'shows',
		item,
		version: null,
		changes: {},
		connection: 'me',
		focuses,
		users: [
			{ user: 'u1', connection: 'me', color: 'blue' },
			{ user: 'u2', connection: 'them', color: 'pink' },
		],
	};
}

/** A connected client in the room of show 1, with another member */
async function joined(overrides: Parameters<typeof options>[0] = {}) {
	const presence = createPresence(options(overrides));
	await settle();

	const socket = FakeSocket.last;
	socket.accept();

	const room = presence.room('shows', '1');
	const listener = spy();
	const unsubscribe = room.subscribe(listener);
	socket.receive(init('r1', '1'));
	await settle();
	socket.take();

	const member = (uid: string) => listener.members().find((member) => member.uid === uid)!;

	return { presence, socket, room, listener, unsubscribe, member };
}

beforeEach(() => {
	vi.useFakeTimers();
	FakeSocket.instances = [];
});

afterEach(() => {
	vi.useRealTimers();
});

test('has a CSS colour for every colour Directus hands out', () => {
	expect(Object.keys(PRESENCE_COLORS)).toEqual([...COLORS]);
});

describe('connection', () => {
	test('opens one socket to /websocket and authenticates', async () => {
		createPresence(options({ url: 'https://cms.test/directus/' }));
		await settle();

		expect(FakeSocket.instances).toHaveLength(1);
		expect(FakeSocket.last.url).toBe('wss://cms.test/directus/websocket');

		FakeSocket.last.onopen!({});

		expect(FakeSocket.last.sent).toEqual([{ type: 'auth', access_token: 'token' }]);
	});

	test('sends nothing but the token until it is accepted', async () => {
		const presence = createPresence(options());
		presence.room('shows', null).subscribe(() => {});
		await settle();

		FakeSocket.last.onopen!({});

		expect(FakeSocket.last.take()).toEqual([{ type: 'auth', access_token: 'token' }]);

		FakeSocket.last.receive({ type: 'auth', status: 'ok' });

		expect(FakeSocket.last.take()).toEqual([join('shows', null)]);
	});

	test('answers pings', async () => {
		const { socket } = await joined();

		socket.receive({ type: 'ping' });

		expect(socket.take()).toEqual([{ type: 'pong' }]);
	});

	test('opens no socket without a token, and tries again on the next subscribe', async () => {
		let token: string | null = null;
		const presence = createPresence(options({ token: () => token }));
		const listener = spy();
		presence.room('shows', null).subscribe(listener);
		await vi.advanceTimersByTimeAsync(60_000);

		expect(FakeSocket.instances).toHaveLength(0);
		expect(listener.members()).toEqual([]);

		token = 'signed-in';
		presence.room('shows', '1').subscribe(() => {});
		await settle();

		expect(FakeSocket.instances).toHaveLength(1);
	});

	test('reconnects with a growing delay, a fresh token and the same rooms and focus', async () => {
		let count = 0;
		const { socket, room, listener } = await joined({ token: async () => `token-${++count}` });
		room.focus('title');
		socket.take();

		socket.close();

		expect(listener.members()).toEqual([]);

		await vi.advanceTimersByTimeAsync(999);
		expect(FakeSocket.instances).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeSocket.instances).toHaveLength(2);

		// This one drops before letting us in, so the next wait is longer.
		FakeSocket.last.close();
		await vi.advanceTimersByTimeAsync(1999);
		expect(FakeSocket.instances).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(FakeSocket.instances).toHaveLength(3);

		const next = FakeSocket.last;
		next.accept();
		const [auth, rejoin] = next.take();

		expect(auth!['access_token']).toMatch(/^token-/);
		expect(auth!['access_token']).not.toBe('token-1');
		expect(rejoin).toEqual(join('shows', '1', 'blue'));

		next.receive(init('r1', '1'));

		expect(next.take()).toEqual([focus('r1', 'title')]);

		// Being let in starts the delays over.
		next.close();
		await vi.advanceTimersByTimeAsync(1000);
		expect(FakeSocket.instances).toHaveLength(4);
	});

	test('waits no longer than 30 seconds', async () => {
		createPresence(options());
		await settle();

		for (let i = 0; i < 8; i++) {
			FakeSocket.last.close();
			await vi.advanceTimersByTimeAsync(30_000);
		}

		expect(FakeSocket.instances).toHaveLength(9);
	});

	test('backs off when Directus lets the token in but closes on the join', async () => {
		const onError = vi.fn();
		const presence = createPresence(options({ onError }));
		presence.room('shows', null).subscribe(() => {});
		await settle();

		FakeSocket.last.accept();

		FakeSocket.last.receive({
			type: 'collab',
			action: 'error',
			code: 'SERVICE_UNAVAILABLE',
			trigger: 'join',
			message: 'Collaborative editing is disabled',
		});

		FakeSocket.last.close();
		await vi.advanceTimersByTimeAsync(1000);
		FakeSocket.last.accept();
		FakeSocket.last.close();
		await vi.advanceTimersByTimeAsync(1000);

		expect(FakeSocket.instances).toHaveLength(2);
		expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'SERVICE_UNAVAILABLE', trigger: 'join' }));
	});

	test('retries when the token cannot be read', async () => {
		const token = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('token');
		createPresence(options({ token }));
		await vi.advanceTimersByTimeAsync(1000);

		expect(FakeSocket.instances).toHaveLength(1);
	});

	test('replaces an expired token on the same socket and rejoins', async () => {
		let token = 'old';
		const { socket, room } = await joined({ token: () => token });
		token = 'new';

		socket.receive({ type: 'auth', status: 'error', error: { code: 'TOKEN_EXPIRED', message: 'Token expired.' } });
		room.focus('title');
		await settle();

		expect(socket.take()).toEqual([{ type: 'auth', access_token: 'new' }]);

		socket.receive({ type: 'auth', status: 'ok' });
		socket.receive(init('r1', '1'));

		expect(socket.take()).toEqual([join('shows', '1', 'blue'), focus('r1', 'title')]);
		expect(FakeSocket.instances).toHaveLength(1);
	});

	test('closes when the session is gone by the time the token expires', async () => {
		let token: string | null = 'old';
		const { socket } = await joined({ token: () => token });
		token = null;

		socket.receive({ type: 'auth', status: 'error', error: { code: 'TOKEN_EXPIRED', message: 'Token expired.' } });
		await vi.advanceTimersByTimeAsync(60_000);

		expect(socket.closed).toBe(true);
		expect(FakeSocket.instances).toHaveLength(1);
	});

	test('close() empties the rooms and stays closed', async () => {
		const { presence, socket, listener } = await joined();

		presence.close();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(socket.closed).toBe(true);
		expect(listener.members()).toEqual([]);
		expect(FakeSocket.instances).toHaveLength(1);
	});
});

describe('rooms', () => {
	test('lists the members with names, colours and who you are', async () => {
		const fetch = fakeUsers({
			u1: { first_name: 'Demo', last_name: 'Person' },
			u2: { first_name: ' ', last_name: null },
		});

		const { listener } = await joined({ fetch });

		expect(listener.members()).toEqual([
			{
				uid: 'me',
				user: { id: 'u1', name: 'Demo Person', initials: 'DP' },
				color: PRESENCE_COLORS.blue,
				focus: null,
				self: true,
			},
			{
				uid: 'them',
				user: { id: 'u2', name: 'Member', initials: 'M' },
				color: PRESENCE_COLORS.pink,
				focus: null,
				self: false,
			},
		]);
	});

	test('shows the name a member on another node came with, without looking them up', async () => {
		const fetch = fakeUsers({ u3: { first_name: 'Local', last_name: 'Namesake' } });
		const { socket, member } = await joined({ fetch });
		const message = init('r1', '1');

		socket.receive({
			...message,
			users: [
				message.users[0],
				{ user: 'u3', connection: 'node:a', color: 'red', remote: 'node', name: 'Grace Brewster Hopper' },
			],
		});

		socket.receive({
			type: 'collab',
			action: 'join',
			room: 'r1',
			user: 'u4',
			connection: 'node:b',
			color: 'green',
			remote: 'node',
			name: 'Ada',
		});

		await settle();

		expect(member('node:a').user).toEqual({ id: 'u3', name: 'Grace Brewster Hopper', initials: 'GH' });
		expect(member('node:b').user).toEqual({ id: 'u4', name: 'Ada', initials: 'A' });

		const asked = fetch.mock.calls.map(([url]) => String(url));
		expect(asked.filter((url) => /u3|u4/.test(url))).toEqual([]);
	});

	test.each([null, '', '  ', undefined])('shows "Member" for a member on another node named %j', async (name) => {
		const { socket, member } = await joined();
		const remote = { user: 'u3', connection: 'node:a', color: 'red', remote: 'node', name };

		socket.receive({ type: 'collab', action: 'join', room: 'r1', ...remote });

		expect(member('node:a').user).toEqual({ id: 'u3', name: 'Member', initials: 'M' });
	});

	test('asks for each user once, with the token, across rooms', async () => {
		const fetch = fakeUsers({ u1: { first_name: 'Demo' } });
		const { presence, socket } = await joined({ fetch });

		presence.room('shows', null).subscribe(() => {});
		socket.receive(init('r2', null));
		socket.receive({ type: 'collab', action: 'join', room: 'r2', user: 'u1', connection: 'tab', color: 'red' });
		await settle();

		// u1, and u2 whose refusal is remembered too.
		expect(fetch).toHaveBeenCalledTimes(2);

		expect(fetch).toHaveBeenCalledWith('http://directus.test/users/u1?fields=first_name,last_name', {
			headers: { Authorization: 'Bearer token' },
		});
	});

	test('shows a neutral label for a user it may not read', async () => {
		const { member } = await joined();

		expect(member('them').user).toEqual({ id: 'u2', name: 'Member', initials: 'M' });
	});

	test('never makes a name out of an email address', async () => {
		const fetch = fakeUsers({ u2: { first_name: null, last_name: null, email: 'ada.lovelace@example.com' } });
		const { member } = await joined({ fetch });

		expect(member('them').user).toEqual({ id: 'u2', name: 'Member', initials: 'M' });
	});

	test('takes initials from whichever name there is', async () => {
		const fetch = fakeUsers({
			u1: { first_name: 'Ada', last_name: '' },
			u2: { first_name: null, last_name: 'ørsted' },
		});

		const { member } = await joined({ fetch });

		expect(member('me').user.initials).toBe('A');
		expect(member('them').user.initials).toBe('Ø');
	});

	test('asks again after a request that failed in passing', async () => {
		const fetch = fakeUsers({ u3: { first_name: 'Grace', last_name: 'Hopper' } });
		fetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
		const presence = createPresence(options({ fetch }));
		await settle();
		FakeSocket.last.accept();

		const listener = spy();
		presence.room('shows', '1').subscribe(listener);
		const message = { ...init('r1', '1'), users: [{ user: 'u3', connection: 'them', color: 'red' }] };

		FakeSocket.last.receive(message);
		await settle();
		expect(listener.members()[0]!.user.initials).toBe('M');

		FakeSocket.last.receive(message);
		await settle();
		expect(listener.members()[0]!.user.initials).toBe('GH');
	});

	test('follows members joining, focusing and leaving', async () => {
		const { socket, listener, member } = await joined();

		socket.receive({ type: 'collab', action: 'join', room: 'r1', user: 'u3', connection: 'third', color: 'green' });
		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'third', field: 'title' });

		expect(listener.members()).toHaveLength(3);
		expect(member('third')).toMatchObject({ color: PRESENCE_COLORS.green, focus: 'title' });

		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'third', field: null });
		expect(member('third').focus).toBeNull();

		socket.receive({ type: 'collab', action: 'leave', room: 'r1', connection: 'third' });
		expect(listener.members().map((member) => member.uid)).toEqual(['me', 'them']);
	});

	test('takes the focuses already there from init', async () => {
		const { socket, member } = await joined();

		socket.receive(init('r1', '1', { them: 'description' }));

		expect(member('them').focus).toBe('description');
	});

	test('matches an init whose item key comes back as a number', async () => {
		const presence = createPresence(options());
		await settle();
		FakeSocket.last.accept();
		const listener = spy();
		presence.room('shows', 7).subscribe(listener);

		FakeSocket.last.receive(init('r7', '7'));

		expect(listener.members()).toHaveLength(2);
	});

	test('empties when the item is deleted', async () => {
		const { socket, listener } = await joined();

		socket.receive({ type: 'collab', action: 'delete', room: 'r1' });

		expect(listener.members()).toEqual([]);
	});

	test('is joined once however many subscribe, and left after the last', async () => {
		const { presence, socket, listener, unsubscribe } = await joined();
		const second = spy();
		const unsubscribeSecond = presence.room('shows', '1').subscribe(second);

		expect(second.members()).toHaveLength(2);
		expect(socket.take()).toEqual([]);

		unsubscribe();
		unsubscribe();
		expect(socket.take()).toEqual([]);

		unsubscribeSecond();
		expect(socket.take()).toEqual([{ type: 'collab', action: 'leave', room: 'r1' }]);

		listener.mockClear();
		socket.receive({ type: 'collab', action: 'leave', room: 'r1', connection: 'them' });
		expect(listener).not.toHaveBeenCalled();

		presence.room('shows', '1').subscribe(() => {});
		expect(socket.take()).toEqual([join('shows', '1', 'blue')]);
	});

	test('is left on arrival when everyone unsubscribed while joining', async () => {
		const presence = createPresence(options());
		await settle();
		FakeSocket.last.accept();
		FakeSocket.last.take();

		presence.room('shows', '1').subscribe(() => {})();
		expect(FakeSocket.last.take()).toEqual([join('shows', '1')]);

		FakeSocket.last.receive(init('r1', '1'));
		expect(FakeSocket.last.take()).toEqual([{ type: 'collab', action: 'leave', room: 'r1' }]);
	});

	test('does not join twice when subscribed again while joining', async () => {
		const presence = createPresence(options());
		await settle();
		FakeSocket.last.accept();
		FakeSocket.last.take();

		presence.room('shows', '1').subscribe(() => {})();
		const listener = spy();
		presence.room('shows', '1').subscribe(listener);
		FakeSocket.last.receive(init('r1', '1'));

		expect(FakeSocket.last.take()).toEqual([join('shows', '1')]);
		expect(listener.members()).toHaveLength(2);
	});
});

describe('focus', () => {
	test('reports focus and blur, once each', async () => {
		const { socket, room, member } = await joined();

		room.focus('title');
		room.focus('title');
		expect(member('me').focus).toBe('title');

		room.blur();
		room.blur();
		expect(member('me').focus).toBeNull();

		expect(socket.take()).toEqual([focus('r1', 'title'), focus('r1', null)]);
	});

	test('holds back a field someone else is in, and claims it when they leave it', async () => {
		const { socket, room, member } = await joined();
		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'them', field: 'title' });

		room.focus('title');

		expect(member('me').focus).toBeNull();
		expect(socket.take()).toEqual([]);

		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'them', field: null });

		expect(member('me').focus).toBe('title');
		expect(socket.take()).toEqual([focus('r1', 'title')]);
	});

	test('gives way when both claimed a field and the other won', async () => {
		const { socket, room } = await joined();
		room.focus('title');
		socket.take();

		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'them', field: 'title' });
		expect(socket.take()).toEqual([focus('r1', null)]);

		socket.receive({ type: 'collab', action: 'leave', room: 'r1', connection: 'them' });
		expect(socket.take()).toEqual([focus('r1', 'title')]);
	});

	test('does not give way to a member on another node, who nobody arbitrates with', async () => {
		const { socket, room, member } = await joined();
		const remote = { user: 'u3', connection: 'node:far', color: 'red', remote: 'node' };
		socket.receive({ type: 'collab', action: 'join', room: 'r1', ...remote });
		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'node:far', field: 'title' });

		room.focus('title');

		expect(socket.take()).toEqual([focus('r1', 'title')]);
		expect(member('me').focus).toBe('title');
		expect(member('node:far').focus).toBe('title');

		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'node:far', field: null });
		socket.receive({ type: 'collab', action: 'focus', room: 'r1', connection: 'node:far', field: 'title' });

		expect(socket.take()).toEqual([]);
	});

	test('knows a member on another node from init too', async () => {
		const { socket, room } = await joined();
		const message = init('r1', '1', { them: 'title' });
		socket.receive({ ...message, users: [message.users[0], { ...message.users[1], remote: 'node' }] });

		room.focus('title');

		expect(socket.take()).toEqual([focus('r1', 'title')]);
	});

	test('sends a focus made before the room let us in', async () => {
		const presence = createPresence(options());
		const room = presence.room('shows', '1');
		room.subscribe(() => {});
		room.focus('title');
		await settle();
		FakeSocket.last.accept();
		FakeSocket.last.take();

		FakeSocket.last.receive(init('r1', '1'));

		expect(FakeSocket.last.take()).toEqual([focus('r1', 'title')]);
	});

	test('forgets the focus when the room is left', async () => {
		const { socket, room, unsubscribe } = await joined();
		room.focus('title');
		unsubscribe();
		socket.take();

		room.subscribe(() => {});
		socket.receive(init('r1', '1'));

		expect(socket.take()).toEqual([join('shows', '1', 'blue')]);
	});
});

test('sends only messages the Directus server accepts', async () => {
	const { socket, room, unsubscribe } = await joined();
	const sent: Record<string, any>[] = [];
	socket.send = (data) => void sent.push(JSON.parse(data));

	room.focus('title');
	room.blur();
	unsubscribe();
	room.subscribe(() => {});

	expect(sent.map((message) => message['action'])).toEqual(['focus', 'focus', 'leave', 'join']);

	for (const message of sent) expect(ClientMessage.safeParse(message).error).toBeUndefined();
});
