import { localFirst } from '@directus/local-first/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		// src/lib/db/generated comes from the running Directus (PUBLIC_DIRECTUS_URL and DIRECTUS_TOKEN in
		// .env) on every dev start and build, and follows its schema while the dev server runs.
		localFirst({ target: 'app', out: 'src/lib/db/generated' }),
		tailwindcss(),
		sveltekit(),
	],
	// sqlite-wasm finds its .wasm file next to its own module, which pre-bundling would move.
	optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
	worker: { format: 'es' },
});
