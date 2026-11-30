import { type Mock, vi } from 'vitest';
import type { Member, PresenceOptions, PresenceSocket, RoomState } from './types.js';

/** A `WebSocket` the test drives: it records what the client sends and plays the server's part */
export class FakeSocket implements PresenceSocket {
	static instances: FakeSocket[] = [];

	static get last(): FakeSocket {
		return FakeSocket.instances.at(-1)!;
	}

	sent: Record<string, any>[] = [];
	closed = false;
	onopen: PresenceSocket['onopen'] = null;
	onmessage: PresenceSocket['onmessage'] = null;
	onclose: PresenceSocket['onclose'] = null;
	onerror: PresenceSocket['onerror'] = null;

	constructor(readonly url: string) {
		FakeSocket.instances.push(this);
	}

	send(data: string): void {
		this.sent.push(JSON.parse(data));
	}

	close(): void {
		if (this.closed) return;

		this.closed = true;
		this.onclose?.({});
	}

	/** What the client sent since the last call */
	take(): Record<string, any>[] {
		return this.sent.splice(0);
	}

	receive(message: unknown): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}

	/** Open the socket and accept the client's token */
	accept(): void {
		this.onopen?.({});
		this.receive({ type: 'auth', status: 'ok' });
	}
}

/** `/users/:id` for the ids given; anyone else is refused */
export function fakeUsers(users: Record<string, Record<string, string | null>>): Mock<typeof fetch> {
	return vi.fn<typeof fetch>(async (input) => {
		const id = new URL(String(input)).pathname.split('/').at(-1)!;

		return users[id] ? Response.json({ data: users[id] }) : new Response(null, { status: 403 });
	});
}

export function options(overrides: Partial<PresenceOptions> = {}): PresenceOptions {
	return {
		url: 'http://directus.test/',
		token: 'token',
		WebSocket: FakeSocket,
		fetch: fakeUsers({}),
		...overrides,
	};
}

/** A listener that keeps the latest state */
export function spy(): Mock<(state: RoomState) => void> & { members(): Member[] } {
	const listener = vi.fn<(state: RoomState) => void>();

	return Object.assign(listener, { members: () => listener.mock.lastCall![0].members });
}

/** Let pending promises (tokens, user lookups) settle */
export async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}
