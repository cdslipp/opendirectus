import { PUBLIC_DIRECTUS_URL } from '$env/static/public';

/** Tokens from Directus' json auth mode, kept in localStorage so the app works offline after one sign-in */
export type Session = { email: string; accessToken: string; refreshToken: string; expiresAt: number };

const KEY = 'theatre:session';

/** Refresh this long before the access token runs out */
const MARGIN_MS = 30_000;

let refreshing: Promise<string | null> | null = null;

export function readSession(): Session | null {
	const stored = localStorage.getItem(KEY);
	return stored ? (JSON.parse(stored) as Session) : null;
}

function store(email: string, data: { access_token: string; refresh_token: string; expires: number }): Session {
	const session: Session = {
		email,
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		expiresAt: Date.now() + data.expires,
	};

	localStorage.setItem(KEY, JSON.stringify(session));
	return session;
}

async function post(path: string, body: unknown): Promise<Response> {
	return fetch(`${PUBLIC_DIRECTUS_URL}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

/** Sign in with email and password. Throws with Directus' message when it refuses. */
export async function signIn(email: string, password: string): Promise<Session> {
	const response = await post('/auth/login', { email, password, mode: 'json' });
	const body = await response.json().catch(() => null);

	if (!response.ok) throw new Error(body?.errors?.[0]?.message ?? `Sign-in failed (${response.status})`);

	return store(email, body.data);
}

export function signOut(): void {
	const session = readSession();
	localStorage.removeItem(KEY);

	// Best effort: the tokens are gone locally whether or not the server hears about it.
	if (session) post('/auth/logout', { refresh_token: session.refreshToken, mode: 'json' }).catch(() => undefined);
}

async function refresh(session: Session): Promise<string | null> {
	let response: Response;

	try {
		response = await post('/auth/refresh', { refresh_token: session.refreshToken, mode: 'json' });
	} catch {
		// Offline: keep the old token. Requests will fail and be retried later.
		return session.accessToken;
	}

	if (response.ok) return store(session.email, (await response.json()).data).accessToken;

	// The refresh token was refused for good: back to guest.
	if (response.status === 400 || response.status === 401 || response.status === 403) {
		localStorage.removeItem(KEY);
		return null;
	}

	return session.accessToken;
}

/** The access token to send, refreshed when it's about to expire; `null` for a guest. */
export async function accessToken(): Promise<string | null> {
	const session = readSession();

	if (!session) return null;
	if (session.expiresAt - Date.now() > MARGIN_MS) return session.accessToken;

	refreshing ??= refresh(session).finally(() => (refreshing = null));
	return refreshing;
}
