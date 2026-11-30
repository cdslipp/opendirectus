import * as svelte from 'prettier-plugin-svelte';

/**
 * The repo's prettier settings (see the root .prettierrc.json), plus Svelte. The plugin is imported
 * rather than named, so prettier finds it when run from the repo root too.
 * @type {import('prettier').Config}
 */
export default {
	printWidth: 120,
	singleQuote: true,
	proseWrap: 'always',
	htmlWhitespaceSensitivity: 'ignore',
	plugins: [svelte],
	overrides: [{ files: '*.svelte', options: { parser: 'svelte' } }],
};
