import { describe, expect, test } from 'vitest';
import { generateFiles } from './generate.js';
import { hashSchema } from './hash.js';
import { projectSchema } from './project.js';
import { blogSnapshot } from './test-utils/snapshot.js';

describe('generateFiles', () => {
	test('renders schema.json, schema.ts and schema.sql with the schema hash', async () => {
		const { schema } = projectSchema(blogSnapshot(), 'app');
		const hash = await hashSchema(schema);

		const result = await generateFiles(blogSnapshot(), 'app');

		expect(result.hash).toBe(hash);
		expect(result.issues).toEqual([]);
		expect(result.files.map((file) => file.name)).toEqual(['schema.json', 'schema.ts', 'schema.sql']);

		const [json, ts, sql] = result.files;

		expect(JSON.parse(json!.content)).toEqual({ schema_hash: hash, schema });
		expect(json!.content.endsWith('}\n')).toBe(true);
		expect(ts!.content).toContain(`target: app, hash: ${hash}`);
		expect(sql!.content).toContain(`target: app, hash: ${hash}`);
	});

	test('passes projection issues through', async () => {
		const input = blogSnapshot();
		input.relations = [];
		input.fields.push({ ...input.fields[0]!, field: 'comments', type: 'alias', schema: null });

		const { issues } = await generateFiles(input, 'app');

		expect(issues.map((issue) => [issue.level, issue.field])).toEqual([['warning', 'comments']]);
	});
});
