import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Snapshot } from '@directus/types';
import { type GeneratedFile, generateFiles } from './generate.js';
import type { ProjectionIssue } from './types.js';

/** Node-only helpers shared by the CLI and the Vite plugin: fetch a snapshot, write what changed. */

export type SnapshotSource = { kind: 'url'; url: string; token: string } | { kind: 'snapshot'; path: string };

export type WriteResult = {
	hash: string;
	issues: ProjectionIssue[];
	/** True when an `error` issue stopped the run; nothing was written */
	failed: boolean;
	/** Paths of the files that differ from what's on disk: written, or with `check` only reported */
	changed: string[];
};

/** Read a snapshot file, or fetch `GET /schema/snapshot` with the token as a Bearer token. */
export async function loadSnapshot(source: SnapshotSource, fetchFn: typeof fetch = fetch): Promise<Snapshot> {
	if (source.kind === 'snapshot') {
		return JSON.parse(await readFile(source.path, 'utf8')) as Snapshot;
	}

	const url = `${source.url.replace(/\/+$/, '')}/schema/snapshot`;
	const response = await fetchFn(url, { headers: { Authorization: `Bearer ${source.token}` } });

	if (!response.ok) {
		throw new Error(`GET ${url} returned ${response.status} ${response.statusText}`);
	}

	return ((await response.json()) as { data: Snapshot }).data;
}

/**
 * Generate one target's files into `out`, writing only those whose content changed, so a no-op
 * run touches nothing. With `check`, or when there's an `error` issue, nothing is written.
 */
export async function writeGenerated(
	snapshot: Snapshot,
	target: string,
	out: string,
	{ check = false }: { check?: boolean } = {},
): Promise<WriteResult> {
	const { files, issues, hash } = await generateFiles(snapshot, target);

	if (issues.some((issue) => issue.level === 'error')) {
		return { hash, issues, failed: true, changed: [] };
	}

	const changed = await changedFiles(out, files);

	if (!check && changed.length > 0) {
		await mkdir(out, { recursive: true });

		for (const file of changed) {
			await writeFile(join(out, file.name), file.content, 'utf8');
		}
	}

	return { hash, issues, failed: false, changed: changed.map((file) => join(out, file.name)) };
}

export function formatIssue(issue: ProjectionIssue): string {
	const location = issue.field === undefined ? issue.collection : `${issue.collection}.${issue.field}`;
	return `${issue.level}: ${location}: ${issue.message}`;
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
