import { env } from '$env/dynamic/public';

/** The Directus API. Set PUBLIC_DIRECTUS_URL in .env to point elsewhere; directus/start.sh serves this one. */
export const DIRECTUS_URL = env.PUBLIC_DIRECTUS_URL || 'http://localhost:8056';
