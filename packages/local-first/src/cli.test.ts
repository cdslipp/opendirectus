import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Snapshot } from '@directus/types';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type CliIo, parseOptions, runCli } from './cli.js';
import { blogSnapshot, field } from './test-utils/snapshot.js';

let dir: string;
let out: string;
let snapshotPath: string;

function createIo(fetchFn: CliIo['fetch'] = vi.fn(), env: CliIo['env'] = {}) {
	const log = vi.fn<(message: string) => void>();
	const error = vi.fn<(message: string) => void>();

	return { log, error, fetch: fetchFn, env };
}

async function writeSnapshot(snapshot: Snapshot): Promise<void> {
	await writeFile(snapshotPath, JSON.stringify(snapshot), 'utf8');
}

function args(...extra: string[]): string[] {
	return ['--target', 'app', '--out', out, '--snapshot', snapshotPath, ...extra];
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'directus-local-first-'));
	out = join(dir, 'generated');
	snapshotPath = join(dir, 'snapshot.json');
	await writeSnapshot(blogSnapshot());
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('runCli', () => {
	test('writes the three files from a snapshot file', async () => {
		const io = createIo();

		expect(await runCli(args(), io)).toBe(0);
		expect((await readdir(out)).sort()).toEqual(['schema.json', 'schema.sql', 'schema.ts']);
		expect(await readFile(join(out, 'schema.ts'), 'utf8')).toContain('export interface Articles {');
		expect(io.log).toHaveBeenCalledWith(`wrote ${join(out, 'schema.ts')}`);
	});

	test('a second run touches nothing', async () => {
		await runCli(args(), createIo());
		const before = await stat(join(out, 'schema.ts'));

		const io = createIo();

		expect(await runCli(args(), io)).toBe(0);
		expect((await stat(join(out, 'schema.ts'))).mtimeMs).toBe(before.mtimeMs);
		expect(io.log.mock.calls).toEqual([[`${out} is up to date`]]);
	});

	test('rewrites only the files that changed', async () => {
		await runCli(args(), createIo());
		await writeFile(join(out, 'schema.sql'), 'stale', 'utf8');

		const io = createIo();

		expect(await runCli(args(), io)).toBe(0);
		expect(io.log.mock.calls).toEqual([[`wrote ${join(out, 'schema.sql')}`]]);
	});

	describe('--check', () => {
		test('exits 0 when everything is up to date', async () => {
			await runCli(args(), createIo());

			const io = createIo();

			expect(await runCli(args('--check'), io)).toBe(0);
			expect(io.error).not.toHaveBeenCalled();
		});

		test('exits 1 and writes nothing when the output directory is empty', async () => {
			const io = createIo();

			expect(await runCli(args('--check'), io)).toBe(1);
			await expect(stat(out)).rejects.toThrow(/ENOENT/);
			expect(io.error).toHaveBeenCalledWith(`${join(out, 'schema.json')} is out of date`);
		});

		test('exits 1 and leaves a stale file alone', async () => {
			await runCli(args(), createIo());
			await writeFile(join(out, 'schema.ts'), 'stale', 'utf8');

			const io = createIo();

			expect(await runCli(args('--check'), io)).toBe(1);
			expect(await readFile(join(out, 'schema.ts'), 'utf8')).toBe('stale');
			expect(io.error.mock.calls).toEqual([[`${join(out, 'schema.ts')} is out of date`]]);
		});

		test('exits 1 when the snapshot changed', async () => {
			await runCli(args(), createIo());

			const changed = blogSnapshot();
			changed.fields.push(field('articles', 'summary', 'text', { sync: ['app'] }));
			await writeSnapshot(changed);

			const io = createIo();

			expect(await runCli(args('--check'), io)).toBe(1);
			expect(io.error).toHaveBeenCalledTimes(3);
		});
	});

	test('error issues exit 1 and write nothing', async () => {
		const withHash = blogSnapshot();
		withHash.fields.push(field('authors', 'password', 'hash', { sync: ['app'] }));
		await writeSnapshot(withHash);

		const io = createIo();

		expect(await runCli(args(), io)).toBe(1);
		await expect(stat(out)).rejects.toThrow(/ENOENT/);
		expect(io.error).toHaveBeenCalledWith('error: authors.password: Hash fields are never synced');
	});

	test('warnings are printed but do not fail the run', async () => {
		const withAlias = blogSnapshot();
		withAlias.fields.push(field('authors', 'articles', 'alias', { sync: ['app'] }));
		await writeSnapshot(withAlias);

		const io = createIo();

		expect(await runCli(args(), io)).toBe(0);

		expect(io.error).toHaveBeenCalledWith(
			'warning: authors.articles: Field of type "alias" has no column and is skipped',
		);
	});

	test('fetches the snapshot from Directus with a Bearer token', async () => {
		const fetchFn = vi.fn<CliIo['fetch']>(async () => Response.json({ data: blogSnapshot() }));
		const io = createIo(fetchFn);

		const code = await runCli(
			['--target', 'app', '--out', out, '--url', 'https://cms.example.org/', '--token', 'secret'],
			io,
		);

		expect(code).toBe(0);

		expect(fetchFn).toHaveBeenCalledWith('https://cms.example.org/schema/snapshot', {
			headers: { Authorization: 'Bearer secret' },
		});

		expect(await readFile(join(out, 'schema.sql'), 'utf8')).toContain('CREATE TABLE IF NOT EXISTS "articles"');
	});

	test('reads the token from DIRECTUS_TOKEN when --token is omitted', async () => {
		const fetchFn = vi.fn<CliIo['fetch']>(async () => Response.json({ data: blogSnapshot() }));
		const io = createIo(fetchFn, { DIRECTUS_TOKEN: 'from-env' });

		const code = await runCli(['--target', 'app', '--out', out, '--url', 'https://cms.example.org'], io);

		expect(code).toBe(0);

		expect(fetchFn).toHaveBeenCalledWith('https://cms.example.org/schema/snapshot', {
			headers: { Authorization: 'Bearer from-env' },
		});
	});

	test('--token wins over DIRECTUS_TOKEN', async () => {
		const fetchFn = vi.fn<CliIo['fetch']>(async () => Response.json({ data: blogSnapshot() }));
		const io = createIo(fetchFn, { DIRECTUS_TOKEN: 'from-env' });

		await runCli(['--target', 'app', '--out', out, '--url', 'https://cms.example.org', '--token', 'from-flag'], io);

		expect(fetchFn).toHaveBeenCalledWith('https://cms.example.org/schema/snapshot', {
			headers: { Authorization: 'Bearer from-flag' },
		});
	});

	test('--url without a token exits 1', async () => {
		const io = createIo();

		expect(await runCli(['--target', 'app', '--out', out, '--url', 'https://cms.example.org'], io)).toBe(1);
		expect(io.error.mock.calls[0]?.[0]).toMatch(/^--url needs --token or the DIRECTUS_TOKEN environment variable/);
	});

	test('a failed fetch exits 1', async () => {
		const fetchFn = vi.fn<CliIo['fetch']>(async () => new Response('nope', { status: 403, statusText: 'Forbidden' }));
		const io = createIo(fetchFn);

		const code = await runCli(
			['--target', 'app', '--out', out, '--url', 'https://cms.example.org', '--token', 'bad'],
			io,
		);

		expect(code).toBe(1);

		expect(io.error).toHaveBeenCalledWith(
			'Could not load the snapshot: GET https://cms.example.org/schema/snapshot returned 403 Forbidden',
		);
	});

	test('invalid flags exit 1 with usage', async () => {
		const io = createIo();

		expect(await runCli(['--out', out], io)).toBe(1);
		expect(io.error.mock.calls[0]?.[0]).toMatch(/^--target is required\n\nUsage:/);
	});
});

describe('parseOptions', () => {
	test('reads a snapshot source', () => {
		expect(parseOptions(['--target', 'admin', '--out', 'gen', '--snapshot', 's.json', '--check'])).toEqual({
			target: 'admin',
			out: 'gen',
			check: true,
			source: { kind: 'snapshot', path: 's.json' },
		});
	});

	test('reads a url source', () => {
		expect(parseOptions(['--target', 'app', '--out', 'gen', '--url', 'https://x', '--token', 't'])).toEqual({
			target: 'app',
			out: 'gen',
			check: false,
			source: { kind: 'url', url: 'https://x', token: 't' },
		});
	});

	test('defaults the url and token to PUBLIC_DIRECTUS_URL and DIRECTUS_TOKEN', () => {
		const env = { PUBLIC_DIRECTUS_URL: 'https://env', DIRECTUS_TOKEN: 'env-token' };

		expect(parseOptions(['--target', 'app', '--out', 'gen'], env).source).toEqual({
			kind: 'url',
			url: 'https://env',
			token: 'env-token',
		});

		expect(parseOptions(['--target', 'app', '--out', 'gen', '--snapshot', 's.json'], env).source).toEqual({
			kind: 'snapshot',
			path: 's.json',
		});
	});

	test.each([
		[['--out', 'gen', '--snapshot', 's.json'], '--target is required'],
		[['--target', 'App', '--out', 'gen', '--snapshot', 's.json'], '--target must match'],
		[['--target', 'app', '--snapshot', 's.json'], '--out is required'],
		[['--target', 'app', '--out', 'gen'], 'One of --url or --snapshot is required'],
		[
			['--target', 'app', '--out', 'gen', '--url', 'https://x'],
			'--url needs --token or the DIRECTUS_TOKEN environment variable',
		],
		[['--target', 'app', '--out', 'gen', '--url', 'https://x', '--token', 't', '--snapshot', 's.json'], 'not both'],
		[['--target', 'app', '--out', 'gen', '--snapshot', 's.json', '--nope'], "Unknown option '--nope'"],
	])('rejects %j', (argv, message) => {
		expect(() => parseOptions(argv)).toThrow(message);
	});
});
