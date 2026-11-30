import type { User } from './types.js';

type Profile = { first_name?: string | null; last_name?: string | null; email?: string | null };

/** The name and initials to show for a user, from whatever of their profile is known */
export function toUser(id: string, profile: Profile = {}): User {
	const names = [profile.first_name, profile.last_name].map((name) => name?.trim() ?? '').filter(Boolean);

	if (names.length > 0) return { id, name: names.join(' '), initials: initials(names) };

	const email = profile.email?.trim();

	if (email) {
		// "ada.lovelace@example.org" gives "AL"
		const parts = email.split('@')[0]!.split(/[._+-]+/);
		return { id, name: email, initials: initials(parts.filter(Boolean).slice(0, 2)) };
	}

	return { id, name: 'Someone', initials: '?' };
}

function initials(words: string[]): string {
	// Array.from keeps a character outside the basic plane in one piece.
	return words.map((word) => Array.from(word)[0]!.toUpperCase()).join('') || '?';
}

export type UsersOptions = {
	url: string;
	token: () => Promise<string | null>;
	fetch: typeof fetch;
	/** A user's name arrived */
	onChange: (id: string) => void;
};

/**
 * Directus only sends user ids to a room, so names are fetched from `/users/:id`, once per user. A
 * refusal is remembered too; a request that failed for passing reasons is made again the next time the
 * user shows up.
 */
export function createUsers(options: UsersOptions) {
	const known = new Map<string, User>();
	const loading = new Set<string>();

	async function load(id: string): Promise<void> {
		loading.add(id);

		try {
			const token = await options.token();

			if (!token) return;

			const response = await options.fetch(
				`${options.url}/users/${encodeURIComponent(id)}?fields=first_name,last_name,email`,
				{ headers: { Authorization: `Bearer ${token}` } },
			);

			if (response.ok) {
				const body = (await response.json()) as { data: Profile };
				known.set(id, toUser(id, body.data));
				options.onChange(id);
			} else if (response.status === 403 || response.status === 404) {
				known.set(id, toUser(id));
			}
		} catch {
			// Offline or a broken response: try again next time.
		} finally {
			loading.delete(id);
		}
	}

	return {
		get: (id: string): User => known.get(id) ?? toUser(id),
		request(id: string): void {
			if (!known.has(id) && !loading.has(id)) void load(id);
		},
	};
}
