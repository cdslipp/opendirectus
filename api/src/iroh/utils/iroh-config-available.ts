import { useEnv } from '@directus/env';

/**
 * Check if iroh configuration exists in the current project's environment configuration
 */
export const irohConfigAvailable = () => {
	const env = useEnv();

	if ('IROH_ENABLED' in env) {
		return env['IROH_ENABLED'] === true;
	}

	return Object.keys(env).some((key) => key.startsWith('IROH_'));
};
