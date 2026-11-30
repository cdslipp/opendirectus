import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Snapshot } from '@directus/types';
import type { ResolvedConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { generateFiles } from './generate.js';
import { blogSnapshot, field } from './test-utils/snapshot.js';
import { localFirst, type LocalFirstOptions } from './vite.js';

let root: string;
let snapshot: Snapshot;
let serverHash: string;
let up: boolean;
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

/** A Directus that serves `/schema/snapshot` and the `schema_hash` of `/local-first/app/changes`. */
const fetchFn = vi.fn(async (input: string | URL | Request) => {
	if (!up) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:8056') });

	const path = new URL(String(input)).pathname;

	if (path === '/schema/snapshot') return Response.json({ data: snapshot });

	if (path === '/local-first/app/changes') {
		return Response.json({ data: { schema_hash: serverHash, permissions_hash: 'admin', changes: [], next: 0 } });
	}

	return new Response(null, { status: 404 });
});

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'directus-local-first-vite-'));
	snapshot = blogSnapshot();
	serverHash = (await generateFiles(snapshot, 'app')).hash;
	up = true;
	logger = { info: vi.fn(), warn: vi.fn() };
	fetchFn.mockClear();
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

/** The plugin after `configResolved`, with its hooks callable outside Vite. `{}` leaves out url and token. */
async function setup(
	options: Partial<LocalFirstOptions> = { url: 'https://cms.test/', token: 'secret' },
	env: Record<string, string> = {},
) {
	const plugin = localFirst({ target: 'app', out: 'src/generated', fetch: fetchFn as typeof fetch, ...options });

	await writeFile(
		join(root, '.env'),
		Object.entries(env)
			.map(([key, value]) => `${key}=${value}`)
			.join('\n'),
	);

	const config = { root, envDir: root, mode: 'development', logger } as unknown as ResolvedConfig;
	await (plugin.configResolved as (config: ResolvedConfig) => Promise<void>)(config);

	const context = {
		error: (message: string): never => {
			throw new Error(message);
		},
	};

	return {
		plugin,
		buildStart: () => (plugin.buildStart as (this: typeof context) => Promise<void>).call(context),
	};
}

const read = (name: string) => readFile(join(root, 'src/generated', name), 'utf8');

describe('buildStart', () => {
	test('fetches the snapshot and writes the three files', async () => {
		const { buildStart } = await setup();

		await buildStart();

		expect(fetchFn).toHaveBeenCalledWith('https://cms.test/schema/snapshot', {
			headers: { Authorization: 'Bearer secret' },
		});

		expect(JSON.parse(await read('schema.json')).schema_hash).toBe(serverHash);
		expect(await read('schema.ts')).toContain('export interface Articles');
		expect(await read('schema.sql')).toContain('CREATE TABLE IF NOT EXISTS');
	});

	test('reads PUBLIC_DIRECTUS_URL and DIRECTUS_TOKEN from the env files', async () => {
		const { buildStart } = await setup(
			{},
			{ PUBLIC_DIRECTUS_URL: 'https://from-env.test', DIRECTUS_TOKEN: 'env-token' },
		);

		await buildStart();

		expect(fetchFn).toHaveBeenCalledWith('https://from-env.test/schema/snapshot', {
			headers: { Authorization: 'Bearer env-token' },
		});
	});

	test('fails without a url or token', async () => {
		const { buildStart } = await setup({});

		await expect(buildStart()).rejects.toThrow('set PUBLIC_DIRECTUS_URL and DIRECTUS_TOKEN');
		expect(fetchFn).not.toHaveBeenCalled();
	});

	test('fails when Directus is unreachable, with the reason', async () => {
		up = false;
		const { buildStart } = await setup();

		await expect(buildStart()).rejects.toThrow(
			'[local-first] could not fetch the schema from Directus at https://cms.test: fetch failed: connect ECONNREFUSED',
		);
	});

	test('fails on error issues and writes nothing', async () => {
		snapshot.fields.push(field('authors', 'password', 'hash', { sync: ['app'] }));
		const { buildStart } = await setup();

		await expect(buildStart()).rejects.toThrow('error: authors.password');
		await expect(stat(join(root, 'src/generated'))).rejects.toThrow('ENOENT');
	});

	test('fetches once however many environments build', async () => {
		const { buildStart } = await setup();

		await Promise.all([buildStart(), buildStart()]);
		await buildStart();

		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	test('leaves unchanged files alone', async () => {
		await (await setup()).buildStart();
		const before = (await stat(join(root, 'src/generated/schema.ts'))).mtimeMs;
		logger.info.mockClear();

		await (await setup()).buildStart();

		expect((await stat(join(root, 'src/generated/schema.ts'))).mtimeMs).toBe(before);
		expect(logger.info).not.toHaveBeenCalled();
	});

	test('logs warnings', async () => {
		snapshot.fields.push(field('authors', 'articles', 'alias', { sync: ['app'] }));

		await (await setup()).buildStart();

		expect(logger.warn).toHaveBeenCalledWith(
			'[local-first] warning: authors.articles: Field of type "alias" has no column and is skipped',
		);
	});
});

describe('poll', () => {
	test('does nothing while the server hash matches', async () => {
		const { plugin, buildStart } = await setup();
		await buildStart();

		expect(await plugin.api.poll()).toBe(false);

		expect(fetchFn).toHaveBeenLastCalledWith('https://cms.test/local-first/app/changes', {
			headers: { Authorization: 'Bearer secret' },
		});
	});

	test('regenerates when the server hash changes, logging warnings once per change', async () => {
		const { plugin, buildStart } = await setup();
		await buildStart();

		snapshot.fields.push(field('authors', 'bio', 'text', { sync: ['app'] }));
		snapshot.fields.push(field('authors', 'articles', 'alias', { sync: ['app'] }));
		serverHash = (await generateFiles(snapshot, 'app')).hash;

		expect(await plugin.api.poll()).toBe(true);
		expect(await read('schema.ts')).toContain('bio: string | null');
		expect(JSON.parse(await read('schema.json')).schema_hash).toBe(serverHash);

		expect(await plugin.api.poll()).toBe(false);
		expect(logger.warn).toHaveBeenCalledTimes(1);
	});

	test('does not refetch a server hash it already acted on', async () => {
		const { plugin, buildStart } = await setup();
		await buildStart();
		serverHash = 'disagrees';

		await plugin.api.poll();
		await plugin.api.poll();

		expect(fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/schema/snapshot'))).toHaveLength(2);
	});

	test('warns once while Directus is unreachable, and keeps the files', async () => {
		const { plugin, buildStart } = await setup();
		await buildStart();
		up = false;

		expect(await plugin.api.poll()).toBe(false);
		expect(await plugin.api.poll()).toBe(false);

		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(logger.warn.mock.calls[0]?.[0]).toContain('ECONNREFUSED');
		expect(JSON.parse(await read('schema.json')).schema_hash).toBe(serverHash);
	});

	test('waits for the first generation', async () => {
		const { plugin } = await setup();

		expect(await plugin.api.poll()).toBe(false);
		expect(fetchFn).not.toHaveBeenCalled();
	});
});
