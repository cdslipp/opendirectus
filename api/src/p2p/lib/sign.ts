import { canonicalJson } from '@directus/local-first';
import type { SecretKey } from '@number0/iroh';
import type { P2PAuth } from '../types.js';

/** One canonicalisation for signatures and schema hashes, shared with `@directus/local-first`. */
export { canonicalJson };

const DOMAIN_PREFIX = 'directus/p2p/0:';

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
