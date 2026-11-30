import { relative, resolve } from 'node:path';
import type { Logger, Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { formatIssue, loadSnapshot, writeGenerated } from './files.js';
import { TARGET_PATTERN } from './project.js';

export type LocalFirstOptions = {
	/** Target name in `directus_fields.sync`, such as `"app"` */
	target: string;
	/** Directory for `schema.json`, `schema.ts` and `schema.sql`, relative to the Vite root */
	out: string;
	/** The Directus URL. Defaults to `PUBLIC_DIRECTUS_URL` from the app's env files */
	url?: string;
	/** A static admin token for `/schema/snapshot`. Defaults to `DIRECTUS_TOKEN` from the env files */
	token?: string;
	/** How often the dev server checks Directus for schema changes, in ms. Default 3000 */
	interval?: number;
	/** For tests */
	fetch?: typeof fetch;
};

export type LocalFirstApi = {
	/** Check the server's schema hash once and regenerate when it differs. Resolves to whether it did. */
	poll(): Promise<boolean>;
};

const PREFIX = '[local-first]';

/**
 * Generate the local-first schema files from a running Directus: on every dev start and build,
 * and, while the dev server runs, whenever the target's schema changes there. A build fails
 * when Directus can't be reached or the projection has errors. See LOCAL_FIRST_SCHEMA.md.
 */
export function localFirst(options: LocalFirstOptions): Plugin & { api: LocalFirstApi } {
	const { target, interval = 3000 } = options;
	const request = options.fetch ?? ((input, init) => fetch(input, init));

	if (!TARGET_PATTERN.test(target)) throw new Error(`${PREFIX} target must match ${TARGET_PATTERN}`);

	let url = '';
	let token = '';
	let root = '';
	let out = '';
	let logger: Logger;
	let settings: Error | null = null;

	/** Hash of the files on disk, once generated */
	let hash: string | null = null;
	/** The last server hash a poll acted on, so a server that disagrees with us isn't refetched every tick */
	let seen: string | null = null;
	let warned: string | null = null;
	let initial: Promise<void> | null = null;
	let running = false;

	/** Fetch the snapshot and write the files that changed. Throws on error issues or when Directus can't be reached. */
	async function regenerate(): Promise<void> {
		if (settings) throw settings;

		let snapshot;

		try {
			snapshot = await loadSnapshot({ kind: 'url', url, token }, request);
		} catch (error) {
			throw new Error(`could not fetch the schema from Directus at ${url}: ${message(error)}`);
		}

		const result = await writeGenerated(snapshot, target, out);

		// Issues belong to a schema, so they're logged once per change, not on every build or poll.
		if (result.hash !== hash) {
			for (const issue of result.issues) {
				if (issue.level === 'warning') logger.warn(`${PREFIX} ${formatIssue(issue)}`);
			}
		}

		if (result.failed) {
			const errors = result.issues.filter((issue) => issue.level === 'error').map(formatIssue);
			throw new Error(`the "${target}" projection has errors, no files were written:\n  ${errors.join('\n  ')}`);
		}

		for (const path of result.changed) logger.info(`${PREFIX} wrote ${relative(root, path)}`);

		hash = result.hash;
	}

	async function poll(): Promise<boolean> {
		if (running || hash === null) return false;

		running = true;

		try {
			const response = await request(`${url}/local-first/${target}/changes`, {
				headers: { Authorization: `Bearer ${token}` },
			});

			if (!response.ok) throw new Error(`GET /local-first/${target}/changes returned ${response.status}`);

			const server = ((await response.json()) as { data: { schema_hash: string } }).data.schema_hash;

			warned = null;

			if (server === hash || server === seen) return false;

			seen = server;
			logger.info(`${PREFIX} the "${target}" schema changed in Directus, regenerating`);
			await regenerate();
			return true;
		} catch (error) {
			const text = `${PREFIX} ${message(error)}`;

			// Once per distinct problem: a stopped Directus would otherwise log every few seconds.
			if (text !== warned) logger.warn(text);
			warned = text;
			return false;
		} finally {
			running = false;
		}
	}

	return {
		name: 'directus-local-first',

		async configResolved(config: ResolvedConfig) {
			logger = config.logger;
			root = config.root;
			out = resolve(root, options.out);

			// vite is a peer dependency: load it here, where it's known to be installed.
			const { loadEnv } = await import('vite');
			const env = loadEnv(config.mode, config.envDir, ['PUBLIC_DIRECTUS_URL', 'DIRECTUS_TOKEN']);

			url = (options.url ?? env['PUBLIC_DIRECTUS_URL'] ?? '').replace(/\/+$/, '');
			token = options.token ?? env['DIRECTUS_TOKEN'] ?? '';

			if (!url || !token) {
				settings = new Error(
					`set PUBLIC_DIRECTUS_URL and DIRECTUS_TOKEN (a static admin token) in .env, or pass url and token`,
				);
			}
		},

		async buildStart() {
			try {
				// Once per run, however many environments the build has.
				await (initial ??= regenerate());
			} catch (error) {
				this.error(`${PREFIX} ${message(error)}`);
			}
		},

		configureServer(server: ViteDevServer) {
			const timer = setInterval(poll, interval);
			timer.unref();
			server.httpServer?.once('close', () => clearInterval(timer));
		},

		api: { poll },
	};
}

function message(error: unknown): string {
	if (error instanceof Error) {
		// fetch's "fetch failed" hides the reason in its cause, which may only carry a code such as ECONNREFUSED.
		const { cause } = error;
		const reason = cause instanceof Error ? cause.message || (cause as NodeJS.ErrnoException).code : undefined;
		return reason ? `${error.message}: ${reason}` : error.message;
	}

	return String(error);
}
