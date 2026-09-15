import { useEnv } from '@directus/env';
import { afterEach, expect, test, vi } from 'vitest';
import { irohConfigAvailable } from './iroh-config-available.js';

vi.mock('@directus/env');

afterEach(() => {
	vi.clearAllMocks();
});

test('Returns false when no iroh configuration exists', () => {
	vi.mocked(useEnv).mockReturnValue({ DB_CLIENT: 'sqlite3' });

	expect(irohConfigAvailable()).toBe(false);
});

test('Returns true when any IROH_ prefixed variable exists', () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: 'abc' });

	expect(irohConfigAvailable()).toBe(true);
});

test('IROH_ENABLED takes precedence over the prefix check', () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_ENABLED: false, IROH_SECRET_KEY: 'abc' });

	expect(irohConfigAvailable()).toBe(false);
});

test('IROH_ENABLED enables iroh on its own', () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_ENABLED: true });

	expect(irohConfigAvailable()).toBe(true);
});

test('Only an exact boolean true enables iroh', () => {
	vi.mocked(useEnv).mockReturnValue({ IROH_ENABLED: 'true' });

	expect(irohConfigAvailable()).toBe(false);
});
