import { defineConfig } from 'vitest/config';

// The unit tests cover plain TypeScript against node:sqlite, so they skip the SvelteKit plugin.
export default defineConfig({
	test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
