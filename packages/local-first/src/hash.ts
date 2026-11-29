import type { LocalSchema } from './types.js';

/**
 * Deterministic JSON with recursively sorted object keys and no whitespace. Same
 * canonicalisation as `api/src/p2p/lib/sign.ts`, so TypeScript and Rust hash identical bytes.
 */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}

	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
	}

	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => {
			if (a < b) return -1;
			if (a > b) return 1;
			return 0;
		});

	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

/** Hex SHA-256 of the schema's canonical JSON. Uses Web Crypto, so it runs in Node and browsers. */
export async function hashSchema(schema: LocalSchema): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson(schema));
	const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);

	return toHex(new Uint8Array(digest));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
