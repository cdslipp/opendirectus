import type { LocalSchema } from './types.js';

/**
 * Deterministic JSON with recursively sorted object keys and no whitespace. Same
 * canonicalisation as `api/src/p2p/lib/sign.ts`, so TypeScript and Rust hash identical bytes.
 */
export function canonicalJson(value: unknown): string {
	// Objects with a `toJSON` method (e.g. `Date`) serialize as their `toJSON` result on the wire, so
	// canonical JSON must hash the same value `JSON.stringify` would emit, not `{}`.
	if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
		return canonicalJson((value as { toJSON: () => unknown }).toJSON());
	}

	if (typeof value === 'bigint') {
		return JSON.stringify(value.toString());
	}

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
