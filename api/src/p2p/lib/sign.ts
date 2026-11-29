import type { SecretKey } from '@number0/iroh';
import type { P2PAuth } from '../types.js';

const DOMAIN_PREFIX = 'directus/p2p/0:';

/**
 * Deterministic JSON serialization with recursively sorted object keys and no insignificant
 * whitespace, so TypeScript and Rust verifiers hash/sign identical byte sequences.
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
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => {
			if (a < b) return -1;
			if (a > b) return 1;
			return 0;
		});

	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Domain-separated UTF-8 bytes signed for any protocol payload (excluding `auth`). */
export function signingBytes(payload: Record<string, unknown>): number[] {
	const { auth: _ignored, ...unsigned } = payload;
	return Array.from(Buffer.from(`${DOMAIN_PREFIX}${canonicalJson(unsigned)}`, 'utf8'));
}

/** Sign a protocol payload using an iroh Ed25519 `SecretKey`. */
export function signPayload(secretKey: SecretKey, payload: Record<string, unknown>): P2PAuth {
	const bytes = signingBytes(payload);
	const signature = secretKey.sign(bytes);

	return {
		alg: 'ed25519',
		issuer: secretKey.public().toString(),
		sig: Buffer.from(signature.toBytes()).toString('base64'),
	};
}

/**
 * Verify a signed protocol payload against its embedded `auth.issuer` (and optionally a pinned root
 * `expectedIssuer`).
 */
export async function verifyPayload(
	payload: Record<string, unknown> & { auth?: P2PAuth },
	expectedIssuer?: string,
): Promise<boolean> {
	const { auth } = payload;

	if (!auth || auth.alg !== 'ed25519' || typeof auth.issuer !== 'string' || typeof auth.sig !== 'string') {
		return false;
	}

	if (expectedIssuer !== undefined && auth.issuer !== expectedIssuer) {
		return false;
	}

	try {
		const { EndpointId, Signature } = await import('@number0/iroh');
		const id = EndpointId.fromString(auth.issuer);
		const sigBytes = Array.from(Buffer.from(auth.sig, 'base64'));
		const sig = Signature.fromBytes(sigBytes);

		id.verify(signingBytes(payload), sig);
		return true;
	} catch {
		return false;
	}
}
