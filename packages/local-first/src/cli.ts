import { parseArgs } from 'node:util';
import type { Snapshot } from '@directus/types';
import { formatIssue, loadSnapshot, type SnapshotSource, writeGenerated } from './files.js';
import { TARGET_PATTERN } from './project.js';

export const USAGE: string = `Usage: directus-local-first --target <name> --out <dir>
       (--url <directus-url> [--token <token>] | --snapshot <file.json>) [--check]

  --target    target name in directus_fields.sync, such as "app" or "admin"
  --out       directory for schema.json, schema.ts and schema.sql
  --url       Directus URL; fetches GET /schema/snapshot (needs a token); defaults to $PUBLIC_DIRECTUS_URL
  --token     static admin token, sent as a Bearer token; defaults to $DIRECTUS_TOKEN
  --snapshot  file from \`directus schema snapshot --format json\`
  --check     write nothing; exit 1 if any file would change`;

export type CliOptions = {
	target: string;
	out: string;
	source: SnapshotSource;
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

	const result = await writeGenerated(snapshot, options.target, options.out, { check: options.check });

	for (const issue of result.issues) {
		io.error(formatIssue(issue));
	}

	if (result.failed) {
		io.error('Projection failed with errors; no files were written.');
		return 1;
	}

	if (options.check) {
		for (const path of result.changed) {
			io.error(`${path} is out of date`);
		}

		return result.changed.length > 0 ? 1 : 0;
	}

	for (const path of result.changed) {
		io.log(`wrote ${path}`);
	}

	if (result.changed.length === 0) {
		io.log(`${options.out} is up to date`);
	}

	return 0;
}

/**
 * `--token` falls back to `DIRECTUS_TOKEN`, so the token needn't sit in argv or shell history, and
 * `--url` to `PUBLIC_DIRECTUS_URL`, the same variables the Vite plugin reads from an app's `.env`.
 */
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

	const { target, out, snapshot } = values;
	const url = values.url ?? (snapshot ? undefined : env['PUBLIC_DIRECTUS_URL']);
	const token = values.token ?? env['DIRECTUS_TOKEN'];

	if (!target) throw new Error('--target is required');
	if (!TARGET_PATTERN.test(target)) throw new Error(`--target must match ${TARGET_PATTERN}`);
	if (!out) throw new Error('--out is required');
	if (url && snapshot) throw new Error('Use either --url or --snapshot, not both');

	const check = values.check === true;

	if (snapshot) {
		return { target, out, check, source: { kind: 'snapshot', path: snapshot } };
	}

	if (!url) throw new Error('One of --url or --snapshot is required (--url defaults to $PUBLIC_DIRECTUS_URL)');
	if (!token) throw new Error('--url needs --token or the DIRECTUS_TOKEN environment variable');

	return { target, out, check, source: { kind: 'url', url, token } };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
