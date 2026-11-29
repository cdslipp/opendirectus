import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Snapshot } from '@directus/types';
import { type GeneratedFile, generateFiles } from './generate.js';
import { TARGET_PATTERN } from './project.js';
import type { ProjectionIssue } from './types.js';

export const USAGE: string = `Usage: directus-local-first --target <name> --out <dir>
       (--url <directus-url> [--token <token>] | --snapshot <file.json>) [--check]

  --target    target name in directus_fields.sync, such as "app" or "admin"
  --out       directory for schema.json, schema.ts and schema.sql
  --url       Directus URL; fetches GET /schema/snapshot (needs a token)
  --token     static admin token, sent as a Bearer token; defaults to $DIRECTUS_TOKEN
  --snapshot  file from \`directus schema snapshot --format json\`
  --check     write nothing; exit 1 if any file would change`;

export type CliOptions = {
	target: string;
	out: string;
	source: { kind: 'url'; url: string; token: string } | { kind: 'snapshot'; path: string };
	check: boolean;
};

export type CliIo = {
	log: (message: string) => void;
	error: (message: string) => void;
	fetch: typeof fetch;
	env: Record<string, string | undefined>;
};

const defaultIo: CliIo = {
	log: (message) => process.stdout.write(`${message}\n`),
	error: (message) => process.stderr.write(`${message}\n`),
	fetch: (input, init) => fetch(input, init),
	env: process.env,
};

/** Run the CLI and return its exit code. */
export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
	let options: CliOptions;

	try {
		options = parseOptions(argv, io.env);
	} catch (error) {
		io.error(`${errorMessage(error)}\n\n${USAGE}`);
		return 1;
	}

	let snapshot: Snapshot;

	try {
		snapshot = await loadSnapshot(options.source, io.fetch);
	} catch (error) {
		io.error(`Could not load the snapshot: ${errorMessage(error)}`);
		return 1;
	}

	const { files, issues } = await generateFiles(snapshot, options.target);

	for (const issue of issues) {
		io.error(formatIssue(issue));
	}

	if (issues.some((issue) => issue.level === 'error')) {
		io.error('Projection failed with errors; no files were written.');
		return 1;
	}

	const changed = await changedFiles(options.out, files);

	if (options.check) {
		for (const file of changed) {
			io.error(`${join(options.out, file.name)} is out of date`);
		}

		return changed.length > 0 ? 1 : 0;
	}

	if (changed.length > 0) {
		await mkdir(options.out, { recursive: true });
	}

	for (const file of changed) {
		await writeFile(join(options.out, file.name), file.content, 'utf8');
		io.log(`wrote ${join(options.out, file.name)}`);
	}

	if (changed.length === 0) {
		io.log(`${options.out} is up to date`);
	}

	return 0;
}

/** `--token` falls back to `DIRECTUS_TOKEN`, so the token needn't sit in argv or shell history. */
export function parseOptions(argv: string[], env: CliIo['env'] = {}): CliOptions {
	const { values } = parseArgs({
		args: argv,
		strict: true,
		options: {
			target: { type: 'string' },
			out: { type: 'string' },
			url: { type: 'string' },
			token: { type: 'string' },
			snapshot: { type: 'string' },
			check: { type: 'boolean', default: false },
		},
	});

	const { target, out, url, snapshot } = values;
	const token = values.token ?? env['DIRECTUS_TOKEN'];

	if (!target) throw new Error('--target is required');
	if (!TARGET_PATTERN.test(target)) throw new Error(`--target must match ${TARGET_PATTERN}`);
	if (!out) throw new Error('--out is required');
	if (url && snapshot) throw new Error('Use either --url or --snapshot, not both');

	const check = values.check === true;

	if (snapshot) {
		return { target, out, check, source: { kind: 'snapshot', path: snapshot } };
	}

	if (!url) throw new Error('One of --url or --snapshot is required');
	if (!token) throw new Error('--url needs --token or the DIRECTUS_TOKEN environment variable');

	return { target, out, check, source: { kind: 'url', url, token } };
}

async function loadSnapshot(source: CliOptions['source'], fetchFn: typeof fetch): Promise<Snapshot> {
	if (source.kind === 'snapshot') {
		return JSON.parse(await readFile(source.path, 'utf8')) as Snapshot;
	}

	const url = `${source.url.replace(/\/+$/, '')}/schema/snapshot`;
	const response = await fetchFn(url, { headers: { Authorization: `Bearer ${source.token}` } });

	if (!response.ok) {
		throw new Error(`GET ${url} returned ${response.status} ${response.statusText}`);
	}

	const body = (await response.json()) as { data: Snapshot };

	return body.data;
}

/** The files whose content differs from what's on disk, or that don't exist yet. */
async function changedFiles(out: string, files: GeneratedFile[]): Promise<GeneratedFile[]> {
	const changed: GeneratedFile[] = [];

	for (const file of files) {
		const current = await readFileIfExists(join(out, file.name));

		if (current !== file.content) changed.push(file);
	}

	return changed;
}

async function readFileIfExists(path: string): Promise<string | null> {
	try {
		return await readFile(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

export function formatIssue(issue: ProjectionIssue): string {
	const location = issue.field === undefined ? issue.collection : `${issue.collection}.${issue.field}`;
	return `${issue.level}: ${location}: ${issue.message}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
