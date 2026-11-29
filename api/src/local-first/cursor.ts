/**
 * The opaque cursor of the `rows` endpoint. It holds the last primary key scanned, which can belong
 * to a row the user can't read, so it is encrypted: AES-256-GCM, as base64url of iv, ciphertext and
 * tag. The target and collection are authenticated with it, so it works for those only.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { InvalidQueryError } from '@directus/errors';
import type { PrimaryKey } from '@directus/types';
import { getSecret } from '../utils/get-secret.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/** The plaintext is padded to a multiple of this, so a cursor's length says nothing about its key. */
const BLOCK_LENGTH = 256;

export function encodeCursor(key: PrimaryKey, target: string, collection: string): string {
	const iv = randomBytes(IV_LENGTH);
	const cipher = createCipheriv(ALGORITHM, encryptionKey(), iv, { authTagLength: TAG_LENGTH });
	cipher.setAAD(binding(target, collection));

	const json = Buffer.from(JSON.stringify(key));
	// Trailing spaces, which `JSON.parse` ignores
	const plaintext = Buffer.alloc(Math.ceil(json.length / BLOCK_LENGTH) * BLOCK_LENGTH, ' ');
	json.copy(plaintext);

	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

	return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

/** The key in a cursor from `encodeCursor`; anything else is an `InvalidQueryError`. */
export function decodeCursor(cursor: unknown, target: string, collection: string): PrimaryKey {
	const invalid = new InvalidQueryError({ reason: `"after" is not a cursor of "${collection}" in "${target}"` });

	if (typeof cursor !== 'string') throw invalid;

	const bytes = Buffer.from(cursor, 'base64url');

	// Decoding skips what isn't base64url, so only the exact encoding is accepted
	if (bytes.length <= IV_LENGTH + TAG_LENGTH || bytes.toString('base64url') !== cursor) throw invalid;

	const iv = bytes.subarray(0, IV_LENGTH);
	const decipher = createDecipheriv(ALGORITHM, encryptionKey(), iv, { authTagLength: TAG_LENGTH });
	decipher.setAAD(binding(target, collection));
	decipher.setAuthTag(bytes.subarray(-TAG_LENGTH));

	try {
		const ciphertext = bytes.subarray(IV_LENGTH, -TAG_LENGTH);
		const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

		return JSON.parse(plaintext.toString()) as PrimaryKey;
	} catch {
		// `final` throws when the tag doesn't match
		throw invalid;
	}
}

/** Derived from the instance `SECRET`, for this use only. */
function encryptionKey(): Buffer {
	return createHash('sha256').update(getSecret()).update('directus/local-first/rows-cursor').digest();
}

function binding(target: string, collection: string): Buffer {
	return Buffer.from(JSON.stringify([target, collection]));
}
