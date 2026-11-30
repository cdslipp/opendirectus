/* eslint-disable no-console -- standalone dev harness; its output is the point */
/**
 * Three-node harness for node-to-node replication over HTTP (NETWORK_NODES.md, step 2): real
 * Directus processes, each with its own sqlite file.
 *
 * Nodes A, B and C run on ports 8071, 8072 and 8073 with the same schema (`notes`: a uuid key and
 * a title, both synced to the `node` target), an account on each for the other two (CRUD on
 * `notes`, not admin) and full-mesh NETWORK_PEERS. Node ids are written into each database after
 * bootstrap, so no iroh endpoint is needed. Then:
 *
 *   1. a row created on B reaches A and C, owned by B everywhere
 *   2. an edit on C to B's row is forwarded to B, and reaches A and C, still owned by B
 *   3. with B stopped, an edit on C is queued (202), and arrives everywhere once B is back
 *   4. a delete on B reaches A and C
 *   5. once converged, the log counts stay put: nothing loops
 *
 * Everything lives in a temp directory (NETWORK_HARNESS_DIR overrides it) with its own CONFIG_PATH
 * per node; api/.env is never read.
 *
 * Run with:  node scripts/network-harness.mjs   (from api/, workspace packages built)
 */

import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const API_DIR = fileURLToPath(new URL('..', import.meta.url));
const INTERVAL_MS = 500;
const TIMEOUT_MS = 30_000;

const parent = process.env['NETWORK_HARNESS_DIR'] ?? tmpdir();
mkdirSync(parent, { recursive: true });
const dir = mkdtempSync(join(parent, 'network-harness-'));

const nodes = [
	{ name: 'A', port: 8071 },
	{ name: 'B', port: 8072 },
	{ name: 'C', port: 8073 },
].map((node) => ({
	...node,
	id: `node-${node.name.toLowerCase()}-${randomUUID().slice(0, 8)}`,
	url: `http://localhost:${node.port}`,
	admin: `admin-${node.name}-${randomBytes(8).toString('hex')}`,
	db: join(dir, `${node.name}.db`),
	config: join(dir, `${node.name}.env`),
}));

const [, b, c] = nodes;

/** The static token of `from`'s account on `on` */
const nodeToken = (from, on) => `node-${from.name}-on-${on.name}`;

for (const node of nodes) {
	const peers = nodes
		.filter((other) => other !== node)
		.map((other) => ({ id: other.id, url: other.url, token: nodeToken(node, other) }));

	const env = {
		PORT: node.port,
		PUBLIC_URL: `${node.url}/`,
		KEY: randomBytes(16).toString('hex'),
		SECRET: randomBytes(32).toString('hex'),
		DB_CLIENT: 'sqlite3',
		DB_FILENAME: node.db,
		ADMIN_EMAIL: 'harness@example.com',
		ADMIN_PASSWORD: 'harness-password',
		ADMIN_TOKEN: node.admin,
		TELEMETRY: 'false',
		CACHE_ENABLED: 'false',
		RATE_LIMITER_ENABLED: 'false',
		P2P_ENABLED: 'false',
		PRESENCE_ENABLED: 'false',
		NETWORK_PEERS: JSON.stringify(peers),
		NETWORK_TARGET: 'node',
		NETWORK_PULL_INTERVAL: INTERVAL_MS,
		LOG_LEVEL: 'info',
	};

	writeFileSync(
		node.config,
		Object.entries(env)
			.map(([k, v]) => `${k}=${v}`)
			.join('\n') + '\n',
	);
}

const processes = new Map();

const kill = (node) => {
	const child = processes.get(node);
	processes.delete(node);

	// Each node runs in its own process group, so this reaches pnpm, tsx and node alike
	try {
		if (child) process.kill(-child.pid, 'SIGTERM');
	} catch {
		// Already gone
	}
};

process.on('exit', () => nodes.forEach(kill));

try {
	await main();
	console.log('\nall network checks passed');
} catch (error) {
	console.error('\nFAILED:', error.stack ?? error.message);
	for (const node of nodes) console.error(`logs: ${join(dir, `${node.name}.log`)}`);
	process.exitCode = 1;
} finally {
	nodes.forEach(kill);
	if (process.exitCode !== 1 && !process.env['NETWORK_HARNESS_KEEP']) rmSync(dir, { recursive: true, force: true });
}

async function main() {
	for (const node of nodes) bootstrap(node);
	await Promise.all(nodes.map(start));
	for (const node of nodes) await seed(node);

	// 1. A row created on B reaches A and C
	const id = randomUUID();
	await api(b, 'POST', '/items/notes', { id, title: 'Hamlet' });
	await everywhere(id, 'Hamlet');
	await ownedEverywhere(id, b);
	console.log('✓ a row created on B reached A and C, owned by B everywhere');

	// 2. An edit on C is forwarded to B, and comes back to A and C
	const edited = await api(c, 'PATCH', `/items/notes/${id}`, { title: 'Hamlet, edited on C' });
	assert.equal(edited.status, 200, 'C answers the forwarded edit with 200');
	assert.equal(edited.body.data.title, 'Hamlet, edited on C', 'C answers with the row as the owner made it');
	assert.equal((await item(b, id))?.title, 'Hamlet, edited on C', 'B has the edit as soon as C answered');
	await everywhere(id, 'Hamlet, edited on C');
	await ownedEverywhere(id, b);

	const onB = await changes(b);
	assert.equal(onB.find((change) => change.key === id).origin, b.id, 'B logged the forwarded edit as its own');
	console.log('✓ an edit on C was forwarded to B and reached A and C, still owned by B');

	// 3. With B down, C queues the edit; it lands once B is back
	kill(b);
	await until(async () => !(await ping(b)), TIMEOUT_MS);

	const queued = await api(c, 'PATCH', `/items/notes/${id}`, { title: 'Hamlet, while B was down' });
	assert.equal(queued.status, 202, `C queues the edit while B is down, got ${queued.status}`);
	assert.equal(count(c, 'directus_network_outbox'), 1, 'the edit waits in C’s outbox');
	assert.equal((await item(c, id))?.title, 'Hamlet, edited on C', 'C does not apply it ahead of the owner');
	console.log('✓ with B stopped, an edit on C was queued');

	await start(b);
	await everywhere(id, 'Hamlet, while B was down');
	await until(() => count(c, 'directus_network_outbox') === 0, TIMEOUT_MS);
	await ownedEverywhere(id, b);
	console.log('✓ the queued edit arrived everywhere once B was back');

	// 4. A delete on B propagates
	const other = randomUUID();
	await api(b, 'POST', '/items/notes', { id: other, title: 'Macbeth' });
	await everywhere(other, 'Macbeth');
	await api(b, 'DELETE', `/items/notes/${other}`);
	await everywhere(other, undefined);
	console.log('✓ a delete on B reached A and C');

	// 5. Nothing loops: after a few rounds, the logs stop growing
	await settle();
	const before = nodes.map((node) => count(node, 'directus_sync_log'));
	await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS * 8));
	const after = nodes.map((node) => count(node, 'directus_sync_log'));
	assert.deepEqual(after, before, 'log counts stay stable after convergence');
	console.log(`✓ nothing loops: log counts stay at ${after.join(', ')} (A, B, C)`);
}

function bootstrap(node) {
	console.log(`bootstrapping ${node.name} (${node.id})`);

	const result = spawnSync('pnpm', ['cli', 'bootstrap'], {
		cwd: API_DIR,
		env: { ...process.env, CONFIG_PATH: node.config },
		encoding: 'utf8',
	});

	assert.equal(result.status, 0, `bootstrap of ${node.name} failed:\n${result.stdout}\n${result.stderr}`);

	// A known node id instead of a generated one, so peers can be configured up front
	const db = new DatabaseSync(node.db);
	db.prepare('INSERT INTO directus_sync_node (id, node_id) VALUES (1, ?)').run(node.id);
	db.close();
}

async function start(node) {
	console.log(`starting ${node.name} on ${node.port}`);

	const log = join(dir, `${node.name}.log`);

	const child = spawn('sh', ['-c', `exec pnpm exec tsx src/start.ts >> "${log}" 2>&1`], {
		cwd: API_DIR,
		env: { ...process.env, NODE_ENV: 'development', SERVE_APP: 'false', CONFIG_PATH: node.config },
		detached: true,
	});

	processes.set(node, child);

	await until(() => ping(node), 60_000);
}

/** The same schema on every node, and an account on it for each other node. */
async function seed(node) {
	await api(node, 'POST', '/collections', {
		collection: 'notes',
		schema: {},
		meta: {},
		fields: [
			{
				field: 'id',
				type: 'uuid',
				meta: { special: ['uuid'], sync: ['node'] },
				schema: { is_primary_key: true, length: 36, has_auto_increment: false },
			},
			{ field: 'title', type: 'string', meta: { sync: ['node'] } },
		],
	});

	const policy = await api(node, 'POST', '/policies', { name: 'Node', admin_access: false, app_access: false });

	for (const action of ['create', 'read', 'update', 'delete']) {
		await api(node, 'POST', '/permissions', {
			policy: policy.body.data.id,
			collection: 'notes',
			action,
			fields: ['*'],
			permissions: {},
		});
	}

	for (const peer of nodes.filter((other) => other !== node)) {
		const user = await api(node, 'POST', '/users', {
			email: `node-${peer.name.toLowerCase()}@example.com`,
			token: nodeToken(peer, node),
			status: 'active',
		});

		await api(node, 'POST', '/access', { user: user.body.data.id, policy: policy.body.data.id });
	}
}

async function api(node, method, path, body) {
	const response = await fetch(node.url + path, {
		method,
		headers: { Authorization: `Bearer ${node.admin}`, 'Content-Type': 'application/json' },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	const text = await response.text();
	const result = { status: response.status, body: text ? JSON.parse(text) : null };

	assert.ok(response.ok, `${method} ${path} on ${node.name}: ${response.status} ${text}`);
	return result;
}

/** The row as the node's admin reads it, or undefined when it isn't there */
async function item(node, id) {
	const response = await fetch(`${node.url}/items/notes/${id}`, { headers: { Authorization: `Bearer ${node.admin}` } });
	return response.ok ? (await response.json()).data : undefined;
}

/** Wait until every node has the row with this title, or doesn't have it (`undefined`) */
async function everywhere(id, title) {
	await until(async () => {
		for (const node of nodes) if ((await item(node, id))?.title !== title) return false;
		return true;
	}, TIMEOUT_MS);
}

async function changes(node) {
	const response = await api(node, 'GET', '/local-first/node/changes?since=0&limit=1000');
	return response.body.data.changes;
}

async function ownedEverywhere(id, owner) {
	for (const node of nodes) {
		const change = (await changes(node)).find((entry) => entry.key === id);
		assert.equal(change?.owner, owner.id, `${node.name} records ${owner.name} as the owner of ${id}`);
	}
}

/** Wait until no log grows for a few pull rounds */
async function settle() {
	let last = '';
	let stable = 0;

	await until(() => {
		const now = nodes.map((node) => count(node, 'directus_sync_log')).join(',');
		stable = now === last ? stable + 1 : 0;
		last = now;
		return stable >= 4;
	}, TIMEOUT_MS);
}

function count(node, table) {
	const db = new DatabaseSync(node.db, { readOnly: true });

	try {
		return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
	} finally {
		db.close();
	}
}

async function ping(node) {
	return (await fetch(`${node.url}/server/ping`).catch(() => null))?.ok ?? false;
}

async function until(check, timeout) {
	const deadline = Date.now() + timeout;

	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out after ${timeout} ms`);
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}
