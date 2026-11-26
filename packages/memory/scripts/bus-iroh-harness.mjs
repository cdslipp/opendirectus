/* eslint-disable no-console -- standalone dev harness; its output is the point */
/**
 * Two-process harness for BusIroh — the real transport, not a mock.
 *
 * Forks three child processes, each binding an actual iroh endpoint, and drives real QUIC
 * connections over loopback with the relay disabled:
 *
 *   A, B  allowlisted peers running a BusIroh each
 *   C     a stranger that is on nobody's allowlist
 *
 * Checks:
 *   1. B publishes  → A receives                     (delivery)
 *   2. A publishes  → B receives                     (delivery, other direction)
 *   3. a 256 KB payload survives the round trip      (no 4 KiB gossip ceiling)
 *   4. subscribers only get their own channel        (channel isolation)
 *   5. a publisher observes its own message          (BusRedis/BusLocal parity)
 *   6. C is disconnected by A                        (the allowlist actually holds)
 *
 * Run with:  node scripts/bus-iroh-harness.mjs      (requires `pnpm build` first)
 */

import assert from 'node:assert';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const NAMESPACE = 'harness';
const ALPN = Array.from(Buffer.from('directus/bus/0'));
const TIMEOUT_MS = 30_000;

/* ------------------------------------------------------------------ child */

if (process.env['HARNESS_ROLE']) {
	const role = process.env['HARNESS_ROLE'];

	const iroh = (await import('@number0/iroh')).default;
	const { Endpoint, EndpointAddr, EndpointId, RelayMode } = iroh;
	const { BusIroh } = await import('../dist/index.js');

	const endpoint = await Endpoint.bind({ alpns: [ALPN] }, RelayMode.disabled());

	// Advertise loopback rather than the 0.0.0.0 wildcard the endpoint binds to
	const addrs = endpoint
		.boundSockets()
		.filter((s) => s.startsWith('0.0.0.0:'))
		.map((s) => `127.0.0.1:${s.split(':').pop()}`);

	const send = (msg) => process.send?.(msg);
	send({ type: 'ready', role, id: endpoint.id().toString(), addrs });

	const toAddr = (peer) => new EndpointAddr(EndpointId.fromString(peer.id), null, peer.addrs);

	let bus;

	process.on('message', async (msg) => {
		try {
			if (msg.type === 'start') {
				bus = new BusIroh({
					endpoint,
					peers: msg.peers.map(toAddr),
					namespace: NAMESPACE,
					onError: (error) => send({ type: 'transport-error', role, error: String(error) }),
				});

				await bus.subscribe('events', (payload) => send({ type: 'received', role, channel: 'events', payload }));
				await bus.subscribe('other', (payload) => send({ type: 'received', role, channel: 'other', payload }));

				// Report once the mesh is up
				const deadline = Date.now() + TIMEOUT_MS;

				while (bus.connectedPeers().length < msg.peers.length && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 50));
				}

				send({ type: 'connected', role, peers: bus.connectedPeers() });
			}

			if (msg.type === 'publish') {
				await bus.publish(msg.channel, msg.payload);
				send({ type: 'published', role });
			}

			if (msg.type === 'intrude') {
				// Raw dial from a peer nobody has allowlisted — the accept handler must hang up
				let rejected = false;

				try {
					const connection = await endpoint.connect(toAddr(msg.target), ALPN);
					const stream = await connection.openBi();

					await stream.send.writeAll([0, 0, 0, 1, 42]);
					// A closed connection surfaces here rather than on the write
					await stream.recv.readExact(1);
				} catch {
					rejected = true;
				}

				send({ type: 'intruded', role, rejected });
			}

			if (msg.type === 'stop') {
				await bus?.destroy();
				await endpoint.close();
				process.exit(0);
			}
		} catch (error) {
			send({ type: 'child-error', role, error: String(error?.stack ?? error) });
		}
	});
} else {
	/* ----------------------------------------------------------------- parent */
	const children = new Map();
	const inbox = [];
	const waiters = [];

	const deliver = (msg) => {
		inbox.push(msg);

		for (const [index, waiter] of waiters.entries()) {
			if (waiter.match(msg)) {
				waiters.splice(index, 1);
				waiter.resolve(msg);
				return;
			}
		}
	};

	/** Wait for a message matching `match`, checking anything already received first */
	const expectMsg = (match, label) =>
		new Promise((resolve, reject) => {
			const found = inbox.find(match);
			if (found) return resolve(found);

			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), TIMEOUT_MS);

			waiters.push({
				match,
				resolve: (msg) => {
					clearTimeout(timer);
					resolve(msg);
				},
			});
		});

	for (const role of ['A', 'B', 'C']) {
		const child = fork(SELF, [], { env: { ...process.env, HARNESS_ROLE: role }, stdio: 'inherit' });
		child.on('message', deliver);
		children.set(role, child);
	}

	const ready = {};

	for (const role of ['A', 'B', 'C']) {
		const msg = await expectMsg((m) => m.type === 'ready' && m.role === role, `${role} ready`);
		ready[role] = { id: msg.id, addrs: msg.addrs };
	}

	console.log('endpoints bound:');
	for (const role of ['A', 'B', 'C']) console.log(`  ${role}  ${ready[role].id.slice(0, 16)}…  ${ready[role].addrs}`);

	// A and B allowlist each other. Nobody allowlists C.
	children.get('A').send({ type: 'start', peers: [ready['B']] });
	children.get('B').send({ type: 'start', peers: [ready['A']] });

	const connectedA = await expectMsg((m) => m.type === 'connected' && m.role === 'A', 'A connected');
	const connectedB = await expectMsg((m) => m.type === 'connected' && m.role === 'B', 'B connected');

	assert.deepEqual(connectedA.peers, [ready['B'].id], 'A should be connected to exactly B');
	assert.deepEqual(connectedB.peers, [ready['A'].id], 'B should be connected to exactly A');
	console.log('✔ 1/6  mesh established over real QUIC');

	// 1. B → A
	children.get('B').send({ type: 'publish', channel: 'events', payload: { from: 'B', n: 1 } });

	const gotA = await expectMsg(
		(m) => m.type === 'received' && m.role === 'A' && m.payload?.from === 'B',
		'A to receive B’s message',
	);

	assert.deepEqual(gotA.payload, { from: 'B', n: 1 });
	assert.equal(gotA.channel, 'events');
	console.log('✔ 2/6  B published → A received');

	// 2. A → B
	children.get('A').send({ type: 'publish', channel: 'events', payload: { from: 'A', n: 2 } });

	const gotB = await expectMsg(
		(m) => m.type === 'received' && m.role === 'B' && m.payload?.from === 'A',
		'B to receive A’s message',
	);

	assert.deepEqual(gotB.payload, { from: 'A', n: 2 });
	console.log('✔ 3/6  A published → B received');

	// 3. A payload far past the 4 KiB limit that gossip would have imposed
	const big = 'x'.repeat(256 * 1024);
	children.get('B').send({ type: 'publish', channel: 'events', payload: { from: 'B', big } });

	const gotBig = await expectMsg(
		(m) => m.type === 'received' && m.role === 'A' && typeof m.payload?.big === 'string',
		'A to receive the 256 KB payload',
	);

	assert.equal(gotBig.payload.big.length, big.length, 'large payload should survive intact');
	assert.equal(gotBig.payload.big, big);
	console.log(`✔ 4/6  256 KB payload delivered intact (gossip would have capped this at 4 KiB)`);

	// 4 + 5. Channel isolation, and the publisher seeing its own message
	children.get('B').send({ type: 'publish', channel: 'other', payload: { from: 'B', tag: 'isolated' } });

	await expectMsg(
		(m) => m.type === 'received' && m.role === 'A' && m.payload?.tag === 'isolated',
		'A to receive on the other channel',
	);

	const selfDelivered = inbox.find((m) => m.type === 'received' && m.role === 'B' && m.payload?.tag === 'isolated');

	assert.ok(selfDelivered, 'publisher should observe its own message, matching BusRedis');
	assert.equal(selfDelivered.channel, 'other');

	const crossTalk = inbox.filter(
		(m) => m.type === 'received' && m.channel === 'events' && m.payload?.tag === 'isolated',
	);

	assert.equal(crossTalk.length, 0, 'messages must not leak across channels');
	console.log('✔ 5/6  channel isolation holds; publisher observes its own message');

	// 6. The stranger
	children.get('C').send({ type: 'intrude', target: ready['A'] });

	const intruded = await expectMsg((m) => m.type === 'intruded', 'C’s intrusion attempt to resolve');
	assert.equal(intruded.rejected, true, 'a peer not on the allowlist must be disconnected');

	const stillFine = await new Promise((resolve) => {
		children.get('A').send({ type: 'publish', channel: 'events', payload: { from: 'A', n: 3 } });

		expectMsg((m) => m.type === 'received' && m.role === 'B' && m.payload?.n === 3, 'A→B after intrusion').then(
			() => resolve(true),
			() => resolve(false),
		);
	});

	assert.ok(stillFine, 'the mesh should be unaffected by the rejected connection');
	console.log('✔ 6/7  unauthorized peer rejected; mesh unaffected');

	// 7. Soak past the 10s reconnect ceiling to ensure healthy links stay up with zero drops
	const soakCount = 6;
	const soakIntervalMs = 2000;

	for (let i = 1; i <= soakCount; i += 1) {
		await new Promise((r) => setTimeout(r, soakIntervalMs));

		const sender = i % 2 === 1 ? 'A' : 'B';
		const receiver = sender === 'A' ? 'B' : 'A';

		children.get(sender).send({ type: 'publish', channel: 'events', payload: { from: sender, soak: i } });

		await expectMsg(
			(m) => m.type === 'received' && m.role === receiver && m.payload?.soak === i,
			`${receiver} to receive soak heartbeat ${i}`,
		);
	}

	const transportErrors = inbox.filter((m) => m.type === 'transport-error');

	assert.equal(
		transportErrors.length,
		0,
		`expected zero transport errors during soak, got: ${JSON.stringify(transportErrors)}`,
	);

	console.log(`✔ 7/7  ${(soakCount * soakIntervalMs) / 1000}s soak passed with zero drops or transport errors`);

	const childErrors = inbox.filter((m) => m.type === 'child-error');
	if (childErrors.length > 0) throw new Error(`child errors: ${JSON.stringify(childErrors, null, 2)}`);

	for (const child of children.values()) child.send({ type: 'stop' });
	await new Promise((r) => setTimeout(r, 500));
	for (const child of children.values()) child.kill();

	console.log('\nAll checks passed — BusIroh works over real QUIC between separate processes.');
	process.exit(0);
}
