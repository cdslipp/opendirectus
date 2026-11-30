import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
export default {
	preprocess: vitePreprocess(),
	compilerOptions: { runes: true },
	// Client-only: every route falls back to index.html and renders in the browser.
	kit: { adapter: adapter({ fallback: 'index.html' }) },
};
