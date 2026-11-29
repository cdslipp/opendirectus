import type { Snapshot } from '@directus/types';
import { emitSqlite } from './emit-sqlite.js';
import { emitTypeScript } from './emit-typescript.js';
import { hashSchema } from './hash.js';
import { projectSchema } from './project.js';
import type { ProjectionIssue } from './types.js';

export type GeneratedFile = {
	/** File name inside the output directory */
	name: string;
	content: string;
};

export type GenerateResult = {
	files: GeneratedFile[];
	issues: ProjectionIssue[];
	hash: string;
};

/** Project a snapshot for one target and render `schema.json`, `schema.ts` and `schema.sql`. */
export async function generateFiles(snapshot: Snapshot, target: string): Promise<GenerateResult> {
	const { schema, issues } = projectSchema(snapshot, target);
	const hash = await hashSchema(schema);

	const files: GeneratedFile[] = [
		{ name: 'schema.json', content: `${JSON.stringify({ schema_hash: hash, schema }, null, '\t')}\n` },
		{ name: 'schema.ts', content: emitTypeScript(schema, hash) },
		{ name: 'schema.sql', content: emitSqlite(schema, hash) },
	];

	return { files, issues, hash };
}
