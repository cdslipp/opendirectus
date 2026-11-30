/* eslint-disable no-console -- standalone dev harness; its output is the point */
/**
 * Two-node harness for presence over `directus/presence/0`: real Directus processes, real iroh.
 *
 * Bootstraps one throwaway sqlite database, then starts two Directus instances against it on ports
 * 8061 (A) and 8062 (B), each with its own IROH_SECRET_KEY and the other in PRESENCE_PEERS. Relays
 * are off, so peers are given as tickets carrying their loopback address. Then:
 *
 *   1. a websocket client on B joins the collab room for shows/1
 *   2. a client on A joins the same room → B sees it join, marked remote with A's node id
 *   3. A focuses `title`                  → B sees the focus
 *   4. A disconnects                      → B sees it leave
 *
 * Everything lives in a temp directory (PRESENCE_HARNESS_DIR overrides it) with its own
 * CONFIG_PATH per node; api/.env is never read.
 *
 * Run with:  node scripts/presence-harness.mjs   (from api/, workspace packages built)
 */

import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iroh from '@number0/iroh';

const { EndpointAddr, EndpointTicket, SecretKey } = iroh;

const API_DIR = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'presence-harness-token';
const TIMEOUT_MS = 20_000;

const parent = process.env['PRESENCE_HARNESS_DIR'] ?? tmpdir();
mkdirSync(parent, { recursive: true });
const dir = mkdtempSync(join(parent, 'presence-harness-'));

const nodes = [
	{ name: 'A', port: 8061, irohPort: 8071 },
	{ name: 'B', port: 8062, irohPort: 8072 },
].map((node) => {
	const key = SecretKey.generate();
	const id = key.public().toString();
	const ticket = EndpointTicket.fromAddr(new EndpointAddr(key.public(), null, [`127.0.0.1:${node.irohPort}`]));
	return { ...node, key: Buffer.from(key.toBytes()).toString('base64'), id, ticket: ticket.toString() };
});

const shared = {
	KEY: randomBytes(16).toString('hex'),
	SECRET: randomBytes(32).toString('hex'),
	DB_CLIENT: 'sqlite3',
	DB_FILENAME: join(dir, 'directus.db'),
	ADMIN_EMAIL: 'harness@example.com',
	ADMIN_PASSWORD: 'harness-password',
	ADMIN_TOKEN: TOKEN,
	TELEMETRY: 'false',
	WEBSOCKETS_ENABLED: 'true',
	IROH_RELAY_URLS: 'disabled',
	PRESENCE_ENABLED: 'true',
	PRESENCE_INTERVAL: '500',
	LOG_LEVEL: 'info',
};

for (const node of nodes) {
	const peer = nodes.find((other) => other !== node);

	const env = {
		...shared,
		PORT: node.port,
		PUBLIC_URL: `http://localhost:${node.port}/`,
		IROH_SECRET_KEY: node.key,
		IROH_BIND_ADDR: `127.0.0.1:${node.irohPort}`,
		PRESENCE_PEERS: peer.ticket,
	};

	node.config = join(dir, `${node.name}.env`);

	writeFileSync(
		node.config,
		Object.entries(env)
			.map(([k, v]) => `${k}=${v}`)
			.join('\n') + '\n',
	);
}

const processes = [];
const sockets = [];

const cleanup = () => {
	for (const socket of sockets) socket.close();

	// Each node runs in its own process group, so this reaches pnpm, tsx and node alike
	for (const child of processes) {
		try {
			process.kill(-child.pid, 'SIGTERM');
		} catch {
			// Already gone
		}
	}
};

process.on('exit', cleanup);

try {
	await main();
	console.log('\nall presence checks passed');
} catch (error) {
	console.error('\nFAILED:', error.message);

	for (const node of nodes) console.error(`logs: ${join(dir, `${node.name}.log`)}`);

	process.exitCode = 1;
} finally {
	cleanup();
	if (process.exitCode !== 1 && !process.env['PRESENCE_HARNESS_KEEP']) rmSync(dir, { recursive: true, force: true });
}

async function main() {
	const [a, b] = nodes;

	console.log(`bootstrapping ${shared.DB_FILENAME}`);

	const bootstrap = spawnSync('pnpm', ['cli', 'bootstrap'], {
		cwd: API_DIR,
		env: { ...process.env, CONFIG_PATH: a.config, PRESENCE_ENABLED: 'false' },
		encoding: 'utf8',
	});

	assert.equal(bootstrap.status, 0, `bootstrap failed:\n${bootstrap.stdout}\n${bootstrap.stderr}`);

	await start(a);

	// Seed on A before B starts, so B loads the schema and settings fresh
	await api(a, 'POST', '/collections', {
		collection: 'shows',
		schema: {},
		meta: {},
		fields: [{ field: 'id', type: 'integer', schema: { is_primary_key: true, has_auto_increment: true } }],
	});

	await api(a, 'POST', '/fields/shows', { field: 'title', type: 'string', meta: { sync: ['app'] } });
	await api(a, 'POST', '/items/shows', { title: 'Hamlet' });
	await api(a, 'PATCH', '/settings', { collaborative_editing_enabled: true });

	await start(b);

	const onB = await client(b);
	await onB.send({ type: 'collab', action: 'join', collection: 'shows', item: 1, version: null });
	const { room } = await onB.next((m) => m.action === 'init');
	console.log('✓ client on B joined the room');

	const onA = await client(a);
	await onA.send({ type: 'collab', action: 'join', collection: 'shows', item: 1, version: null });
	const init = await onA.next((m) => m.action === 'init');
	assert.equal(init.room, room, 'both nodes key the room the same way');

	const join = await onB.next((m) => m.action === 'join');
	assert.equal(join.remote, a.id, 'join is marked remote with A’s node id');
	assert.equal(join.connection, `${a.id}:${init.connection}`);
	console.log(`✓ B saw A join (remote ${join.remote.slice(0, 10)}…, name "${join.name}")`);

	await onA.send({ type: 'collab', action: 'focus', room, field: 'title' });
	const focus = await onB.next((m) => m.action === 'focus');
	assert.deepEqual([focus.connection, focus.field], [join.connection, 'title']);
	console.log('✓ B saw A focus title');

	onA.close();
	const leave = await onB.next((m) => m.action === 'leave');
	assert.equal(leave.connection, join.connection);
	console.log('✓ B saw A leave');
}

async function start(node) {
	console.log(`starting node ${node.name} on ${node.port} (${node.id.slice(0, 10)}…)`);

	const log = join(dir, `${node.name}.log`);

	const child = spawn('sh', ['-c', `exec pnpm exec tsx src/start.ts > "${log}" 2>&1`], {
		cwd: API_DIR,
		env: { ...process.env, NODE_ENV: 'development', SERVE_APP: 'false', CONFIG_PATH: node.config },
		detached: true,
	});

	processes.push(child);

	await until(async () => (await fetch(`http://localhost:${node.port}/server/ping`).catch(() => null))?.ok, 60_000);
}

async function api(node, method, path, body) {
	const response = await fetch(`http://localhost:${node.port}${path}`, {
		method,
		headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

	assert.ok(response.ok, `${method} ${path} on ${node.name}: ${response.status} ${await response.text()}`);
}

/** An authenticated websocket client with a queue of received messages */
async function client(node) {
	const socket = new WebSocket(`ws://localhost:${node.port}/websocket`);
	const received = [];

	sockets.push(socket);
	socket.addEventListener('message', (event) => received.push(JSON.parse(event.data)));

	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve);
		socket.addEventListener('error', reject);
	});

	const self = {
		send: async (message) => socket.send(JSON.stringify(message)),
		close: () => socket.close(),
		/** The next unseen message matching `match` */
		next: async (match) => {
			let found;

			await until(() => {
				const index = received.findIndex((m) => match(m) || (m.type === 'collab' && m.action === 'error'));
				if (index === -1) return false;
				[found] = received.splice(index, 1);
				return true;
			}, TIMEOUT_MS);

			if (found.action === 'error') throw new Error(`collab error on ${node.name}: ${found.message}`);

			return found;
		},
	};

	await self.send({ type: 'auth', access_token: TOKEN });
	await self.next((m) => m.type === 'auth' && m.status === 'ok');

	return self;
}

async function until(check, timeout) {
	const deadline = Date.now() + timeout;

	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out after ${timeout} ms`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
