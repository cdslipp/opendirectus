import { useEnv } from '@directus/env';
import { DEFAULT_ALPN } from '@directus/memory';
import { Endpoint, type EndpointOptions, RelayMode } from '@number0/iroh';

/** The env snapshot, threaded through the helpers so they all read the same one */
type Env = ReturnType<typeof useEnv>;

/** Ed25519 seed length. An `IROH_SECRET_KEY` that decodes to anything else is a config error. */
const SECRET_KEY_BYTES = 32;

/** Sentinel for `IROH_RELAY_URLS` that turns relaying off entirely */
const RELAY_DISABLED = 'disabled';

/**
 * Bind a new iroh endpoint from the global env configuration.
 *
 * @returns New bound endpoint identified by `IROH_SECRET_KEY`
 */
export const createEndpoint = async (): Promise<Endpoint> => {
	const env = useEnv();

	const options: EndpointOptions = {
		secretKey: secretKeyFromEnv(env),
		// Must be declared at bind time. Without it the endpoint advertises no protocol and
		// `acceptNext()` never yields a connection
		alpns: [Array.from(Buffer.from((env['IROH_ALPN'] as string) ?? DEFAULT_ALPN))],
	};

	if (env['IROH_BIND_ADDR']) {
		options.bindAddr = env['IROH_BIND_ADDR'] as string;
	}

	return await Endpoint.bind(options, relayModeFromEnv(env));
};

/**
 * This node's persistent identity, as raw key bytes.
 *
 * @NOTE deliberately required rather than generated on the fly. An endpoint bound to a random key
 * gets a new `EndpointId` on every restart, which silently drops it off every peer's allowlist.
 */
const secretKeyFromEnv = (env: Env): number[] => {
	const configured = env['IROH_SECRET_KEY'];

	if (!configured) {
		throw new Error(`IROH_SECRET_KEY is required when iroh is enabled. Generate one with "directus iroh key"`);
	}

	const bytes = Buffer.from(String(configured), 'base64');

	if (bytes.length !== SECRET_KEY_BYTES) {
		throw new Error(
			`IROH_SECRET_KEY must be ${SECRET_KEY_BYTES} base64-encoded bytes, got ${bytes.length}. Generate one with "directus iroh key"`,
		);
	}

	return Array.from(bytes);
};

/**
 * Which relays to use for NAT traversal.
 *
 * Relays only forward end-to-end encrypted QUIC traffic — they see ciphertext, store nothing, and
 * participate in no protocol — so defaulting to the public ones leaks nothing.
 */
const relayModeFromEnv = (env: Env): RelayMode => {
	const configured = (env['IROH_RELAY_URLS'] as unknown[] | undefined)?.map((url) => String(url)) ?? [];

	if (configured.length === 0) {
		return RelayMode.defaultMode();
	}

	if (configured.length === 1 && configured[0] === RELAY_DISABLED) {
		// Direct connections only — peers must be mutually reachable. Intended for a LAN or a single
		// host, and what the test ladder's rung 2 runs with
		return RelayMode.disabled();
	}

	return RelayMode.customFromUrls(configured);
};
