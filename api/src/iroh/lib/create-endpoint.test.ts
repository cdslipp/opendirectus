import { useEnv } from '@directus/env';
import { DEFAULT_ALPN } from '@directus/memory';
import { Endpoint, RelayMode, SecretKey } from '@number0/iroh';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createEndpoint } from './create-endpoint.js';

vi.mock('@directus/env');

vi.mock('@number0/iroh', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@number0/iroh')>();

	return {
		...actual,
		Endpoint: { bind: vi.fn() },
		RelayMode: {
			defaultMode: vi.fn(() => 'default'),
			disabled: vi.fn(() => 'disabled'),
			customFromUrls: vi.fn((urls: string[]) => `custom:${urls.join(',')}`),
		},
	};
});

const secretKey = Buffer.from(SecretKey.generate().toBytes()).toString('base64');

beforeEach(() => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: secretKey });
});

afterEach(() => {
	vi.clearAllMocks();
});

test('Binds with the configured key and the default ALPN', async () => {
	await createEndpoint();

	expect(Endpoint.bind).toHaveBeenCalledWith(
		{
			secretKey: Array.from(Buffer.from(secretKey, 'base64')),
			alpns: [Array.from(Buffer.from(DEFAULT_ALPN))],
		},
		'default',
	);
});

test('Uses a custom ALPN when configured', async () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: secretKey, IROH_ALPN: 'directus/bus/9' });

	await createEndpoint();

	expect(vi.mocked(Endpoint.bind).mock.calls[0]![0]!.alpns).toEqual([Array.from(Buffer.from('directus/bus/9'))]);
});

test('Passes a bind address through when configured', async () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: secretKey, IROH_BIND_ADDR: '0.0.0.0:4242' });

	await createEndpoint();

	expect(vi.mocked(Endpoint.bind).mock.calls[0]![0]!.bindAddr).toBe('0.0.0.0:4242');
});

test('Omits the bind address when it is not configured', async () => {
	await createEndpoint();

	expect(vi.mocked(Endpoint.bind).mock.calls[0]![0]).not.toHaveProperty('bindAddr');
});

test('Defaults to the public relays when none are configured', async () => {
	await createEndpoint();

	expect(RelayMode.defaultMode).toHaveBeenCalled();
});

test('Disables relaying on the "disabled" sentinel', async () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: secretKey, IROH_RELAY_URLS: ['disabled'] });

	await createEndpoint();

	expect(RelayMode.disabled).toHaveBeenCalled();
});

test('Uses custom relays when URLs are configured', async () => {
	vi.mocked(useEnv).mockReturnValue({
		IROH_SECRET_KEY: secretKey,
		IROH_RELAY_URLS: ['https://relay.example/', 'https://relay2.example/'],
	});

	await createEndpoint();

	expect(RelayMode.customFromUrls).toHaveBeenCalledWith(['https://relay.example/', 'https://relay2.example/']);
});

test('Throws when the secret key is missing', async () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_PEERS: [] });

	await expect(createEndpoint()).rejects.toThrowError(/IROH_SECRET_KEY is required/);
});

test('Throws when the secret key is not 32 bytes', async () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: Buffer.from('too short').toString('base64') });

	await expect(createEndpoint()).rejects.toThrowError(/must be 32 base64-encoded bytes, got 9/);
});
