import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { mkdtemp, rm, readFile, writeFile, readdir, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildXlinkLoginCode, cachedXlinkAuthorize } from '../dist/cync/xlink-login.js';
import { XlinkResourceStore, platformResourceScope, XlinkIdentityError } from '../dist/cync/xlink-resource.js';
import { ConfigClient } from '../dist/cync/config-client.js';
import { CyncClient } from '../dist/cync/cync-client.js';
import { TcpClient } from '../dist/cync/tcp-client.js';
import { CyncAppPlatform } from '../dist/platform.js';
import { CyncTokenStore } from '../dist/cync/token-store.js';
const identity = '0123456789abcdef';
const login = () => buildXlinkLoginCode('123', 'FAKE-AUTH-SECRET', identity);
const config = { meshes: [] };
const silent = { debug() {}, info() {}, warn() {}, error() {} };
function frame(type, body = []) {
	const header = Buffer.alloc(5); header[0] = type; header.writeUInt32BE(body.length, 1);
	return Buffer.concat([header, Buffer.from(body)]);
}
class SocketDouble extends EventEmitter {
	destroyed = false;
	writes = [];
	response;
	write(packet) {
		this.writes.push(Buffer.from(packet));
		if (packet[0] === 0x13 && this.response) {
			globalThis.queueMicrotask(() => this.response(this));
		}
		return true;
	}
	destroy() {
		if (!this.destroyed) {
			this.destroyed = true; globalThis.queueMicrotask(() => this.emit('close', false));
		}
		return this;
	}
}
function harness(t, response = socket => socket.emit('data', frame(0x18, [0, 0]))) {
	const lines = []; const sockets = [];
	const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(key => [key, (...values) => lines.push(values.join(' '))]));
	const tcp = new TcpClient(log);
	tcp.openTlsSocket = async () => {
		const socket = new SocketDouble(); socket.response = response; sockets.push(socket); return socket;
	};
	t.after(() => tcp.disconnect());
	return { tcp, sockets, lines };
}
async function directory(t) {
	const root = await mkdtemp(path.join(tmpdir(), 'cync-mitigation-'));
	t.after(() => rm(root, { recursive: true, force: true })); return root;
}
async function until(predicate) {
	for (let count = 0; count < 100; count++) {
		if (predicate()) {
			return;
		} await delay(5);
	}
	assert.fail('Synthetic condition not reached');
}

test('SDK login byte-exact vector, uint32/header lengths and validated account-bound legacy recovery', () => {
	const packet = buildXlinkLoginCode('270544960', 'ABC', identity);
	assert.equal(Buffer.from(packet).toString('hex'), '130000001e031020304000034142430200b41030313233343536373839616263646566');
	const large = buildXlinkLoginCode('4294967295', 'x'.repeat(300), identity);
	assert.equal(Buffer.from(large).readUInt32BE(1), 327);
	for (const user of ['0', '-1', '123x', '4294967296', '1.5']) {
		assert.throws(() => buildXlinkLoginCode(user, 'ABC', identity));
	}
	assert.throws(() => buildXlinkLoginCode('123', 'ABC', 'bad-resource'));
	assert.throws(() => buildXlinkLoginCode('123', 'é', identity));
	const legacy = Buffer.from(ConfigClient.buildLanLoginCode('123', 'FAKE-AUTH-SECRET')).toString('base64');
	assert.equal(cachedXlinkAuthorize('123', legacy), 'FAKE-AUTH-SECRET');
	assert.equal(cachedXlinkAuthorize('456', legacy), undefined);
	assert.equal(cachedXlinkAuthorize('123', 'invalid'), undefined);
});

test('identity is random, persistent, private and stable across concurrent calls and orderly restart', async t => {
	const root = await directory(t); const first = new XlinkResourceStore(root, 'slot');
	const values = await Promise.all(Array.from({ length: 10 }, () => first.acquire()));
	assert.match(values[0], /^[a-f0-9]{16}$/); assert.ok(values.every(value => value === values[0]));
	const folder = path.join(root, 'homebridge-cync-app', 'xlink-identities');
	for (const file of await readdir(folder)) {
		assert.equal((await stat(path.join(folder, file))).mode & 0o777, 0o600);
	}
	await first.release();
	const restarted = new XlinkResourceStore(root, 'slot'); assert.equal(await restarted.acquire(), values[0]);
	await restarted.release();
});

test('independent platform scopes and roots differ; an active same-slot collision fails closed', async t => {
	const root = await directory(t); const otherRoot = await directory(t);
	const a = new XlinkResourceStore(root, platformResourceScope({ name: 'A' }));
	const b = new XlinkResourceStore(root, platformResourceScope({ name: 'B' }));
	const child = new XlinkResourceStore(root, platformResourceScope({ _bridge: { username: 'FAKE-CHILD' } }));
	const separate = new XlinkResourceStore(otherRoot, 'slot');
	const stores = [a, b, child, separate]; t.after(() => Promise.all(stores.map(store => store.release())));
	const values = await Promise.all(stores.map(store => store.acquire())); assert.equal(new Set(values).size, 4);
	assert.equal(platformResourceScope({ name: 'duplicate' }), platformResourceScope({ name: 'duplicate' }));
	const one = new XlinkResourceStore(root, 'shared'); const two = new XlinkResourceStore(root, 'shared');
	const results = await Promise.allSettled([one.acquire(), two.acquire()]);
	assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
	await Promise.all([one.release(), two.release()]);
});

test('identity corruption, interrupted locks and persistence errors never create ephemeral fallback identity', async t => {
	const root = await directory(t); const store = new XlinkResourceStore(root, 'slot');
	const resource = await store.acquire(); await store.release();
	const folder = path.join(root, 'homebridge-cync-app', 'xlink-identities'); const file = (await readdir(folder)).find(name => name.endsWith('.json'));
	await writeFile(path.join(folder, file), '{"resource":"FAKE-PRIVATE-CORRUPTION"}');
	await assert.rejects(new XlinkResourceStore(root, 'slot').acquire(), error => !error.message.includes('FAKE-PRIVATE-CORRUPTION'));
	assert.match(resource, /^[a-f0-9]{16}$/);
	const blocked = path.join(root, 'not-a-directory'); await writeFile(blocked, 'x');
	await assert.rejects(new XlinkResourceStore(blocked, 'slot').acquire(), /identity storage/);
	const locked = new XlinkResourceStore(root, 'locked'); await mkdir(`${locked.file}.lock`);
	await assert.rejects(locked.acquire(), /identity storage/);
});

test('shutdown can reclaim a dead process lease without changing resource', async t => {
	const root = await directory(t); const store = new XlinkResourceStore(root, 'slot');
	const resource = await store.acquire(); await store.release();
	await writeFile(`${store.file}.lease`, JSON.stringify({ pid: 2147483647, nonce: '0'.repeat(32) }), { mode: 0o600 });
	const restarted = new XlinkResourceStore(root, 'slot'); assert.equal(await restarted.acquire(), resource); await restarted.release();
});

test('fragmented/coalesced login gates command writes and mesh initialization until status zero', async t => {
	const h = harness(t, undefined); h.sockets.length = 0;
	// Override the default response with a deliberately delayed synthetic peer.
	h.tcp.openTlsSocket = async () => {
		const socket = new SocketDouble(); h.sockets.push(socket); return socket;
	};
	let mesh = 0; h.tcp.scheduleMeshStateRefresh = () => {
		mesh++;
	};
	const connected = h.tcp.connect(login(), config); await until(() => h.sockets.length && h.sockets[0].writes.length);
	const waitingCommandReadiness = h.tcp.ensureConnected();
	const socket = h.sockets[0]; assert.equal(h.tcp.authenticated, false); assert.equal(h.tcp.heartbeatTimer, null);
	h.tcp.writeSocket(Buffer.from([1]), 'synthetic command'); assert.equal(socket.writes.length, 1); assert.equal(mesh, 0);
	const ack = frame(0x18, [0, 0]); socket.emit('data', ack.subarray(0, 3)); assert.equal(h.tcp.authenticated, false);
	socket.emit('data', Buffer.concat([ack.subarray(3), frame(0xdb)])); await connected; assert.equal(await waitingCommandReadiness, true);
	assert.equal(h.tcp.authenticated, true); assert.ok(h.tcp.heartbeatTimer);
	h.tcp.writeSocket(Buffer.from([1]), 'synthetic command'); assert.equal(socket.writes.length, 2);
	for (const secret of ['FAKE-AUTH-SECRET', identity]) {
		assert.ok(!h.lines.join(' ').includes(secret));
	}
});

test('login status 3 is rejection, not extrusion; malformed and timed-out logins clean up', async t => {
	for (const body of [[3, 0], [0]]) {
		const h = harness(t, socket => socket.emit('data', frame(0x18, body)));
		await assert.rejects(h.tcp.connect(login(), config), /not authenticated/);
		assert.equal(h.tcp.extrusionCount, 0); assert.equal(h.tcp.isRecoverySuspended(), true);
		assert.equal(h.tcp.authenticationTimer, null); assert.equal(h.tcp.heartbeatTimer, null);
		assert.equal(await h.tcp.ensureConnected(), false);
	}
	const h = harness(t); h.tcp.authenticationTimeoutMs = 15;
	h.tcp.openTlsSocket = async () => {
		const socket = new SocketDouble(); h.sockets.push(socket); return socket;
	};
	await assert.rejects(h.tcp.connect(login(), config)); assert.equal(h.sockets[0].destroyed, true);
	assert.equal(h.tcp.authenticationTimer, null); assert.equal(h.tcp.authenticated, false);
});

test('extrusion permits one cooldown recovery and then suspends without rotating or reauthenticating', async t => {
	const h = harness(t); h.tcp.extrusionRetryDelayMs = 20;
	await h.tcp.connect(login(), config); h.sockets[0].emit('data', frame(0xe3, [3]));
	assert.equal(h.tcp.authenticated, false); assert.equal(await h.tcp.ensureConnected(), false);
	await until(() => h.sockets.length === 2 && h.tcp.authenticated);
	assert.deepEqual(h.sockets[1].writes[0], h.sockets[0].writes[0]);
	h.sockets[1].emit('data', frame(0xe3, [3])); await delay(40);
	assert.equal(h.tcp.isRecoverySuspended(), true); assert.equal(h.sockets.length, 2);
	assert.equal(await h.tcp.ensureConnected(), false); assert.equal(h.tcp.reconnectTimer, null);
	assert.ok(h.lines.some(line => line.includes('Repeated Xlink extrusion')));
	for (const secret of ['FAKE-AUTH-SECRET', identity]) {
		assert.ok(!h.lines.join(' ').includes(secret));
	}
});

test('disconnect cancels auth; account switch ignores stale socket responses and resets bounded state', async t => {
	const h = harness(t); await h.tcp.connect(login(), config); const old = h.sockets[0]; const stale = old.listeners('data')[0];
	await h.tcp.connect(buildXlinkLoginCode('456', 'NEW-FAKE-AUTH', identity), config);
	assert.equal(old.destroyed, true); stale(frame(0xe3, [3])); assert.equal(h.tcp.extrusionCount, 0);
	assert.equal(h.tcp.authenticated, true); await h.tcp.disconnect();
	assert.equal(h.tcp.authenticationTimer, null); assert.equal(h.tcp.heartbeatTimer, null); assert.equal(h.tcp.postLoginTimer, null);
	const pending = harness(t); pending.tcp.openTlsSocket = async () => {
		const socket = new SocketDouble(); pending.sockets.push(socket); return socket;
	};
	const attempt = pending.tcp.connect(login(), config).catch(error => error); await until(() => pending.tcp.authentication);
	await pending.tcp.disconnect(); assert.ok(await attempt instanceof Error); assert.equal(pending.tcp.authenticated, false);
});

test('CyncClient rebuilds current-account SDK login, preserves identity across accounts, ignores legacy cached frame', async t => {
	const root = await directory(t); const packets = [];
	const tcp = { applyLanTopology() {}, onDeviceUpdate() {}, async connect(packet) {
		packets.push(Buffer.from(packet));
	}, async disconnect() {} };
	const client = new CyncClient(new ConfigClient(silent), tcp, { username: 'test@example.invalid', password: 'fake' }, root, silent, 'instance');
	client.session = { accessToken: 'FAKE-REST', userId: '123' };
	client.tokenData = { userId: '123', accessToken: 'FAKE-REST', authorize: 'FAKE-AUTH-SECRET', lanLoginCode: 'obsolete' };
	await client.startTransport(config, Buffer.from([1])); await client.startTransport(config, Buffer.from([2]));
	assert.deepEqual(packets[0], packets[1]); assert.notEqual(packets[0].length, 1);
	const resource = packets[0].subarray(-16).toString('ascii'); assert.match(resource, /^[a-f0-9]{16}$/);
	client.tokenData = { userId: '456', accessToken: 'OTHER-FAKE-REST', authorize: 'OTHER-FAKE-AUTH' };
	client.session = { accessToken: 'OTHER-FAKE-REST', userId: '456' };
	await client.startTransport(config, Buffer.from([3])); assert.equal(packets[2].readUInt32BE(6), 456);
	assert.equal(packets[2].subarray(-16).toString('ascii'), resource); await client.stopTransport();
	const stored = await readFile(client.xlinkIdentity.file, 'utf8'); assert.ok(!stored.includes('FAKE-AUTH'));
});


test('concurrent connects share one authentication attempt; rejection cannot be overturned by a coalesced success', async t => {
	const h = harness(t);
	await Promise.all([h.tcp.connect(login(), config), h.tcp.connect(login(), config)]);
	assert.equal(h.sockets.length, 1); assert.equal(h.sockets[0].writes.length, 1);
	const denied = harness(t, socket => socket.emit('data', Buffer.concat([frame(0x18, [3, 0]), frame(0x18, [0, 0])])));
	await assert.rejects(denied.tcp.connect(login(), config)); assert.equal(denied.tcp.authenticated, false);
	assert.equal(denied.tcp.heartbeatTimer, null);
});

test('shutdown closes pending transport sockets and removes their temporary listeners', async t => {
	const h = harness(t); const socket = new SocketDouble();
	const pending = h.tcp.awaitConnection(socket, 'connect').catch(error => error);
	await h.tcp.disconnect(); assert.ok(await pending instanceof Error);
	assert.equal(h.tcp.openingSockets.size, 0); assert.equal(socket.listenerCount('connect'), 0);
	assert.equal(socket.listenerCount('error'), 0);
});

test('Cync shutdown supersedes asynchronous identity acquisition before any socket opens', async t => {
	const root = await directory(t); let resolve; let connected = false;
	const tcp = { applyLanTopology() {}, onDeviceUpdate() {}, async connect() {
		connected = true;
	}, async disconnect() {} };
	const client = new CyncClient(new ConfigClient(silent), tcp, { username: 'test@example.invalid', password: 'fake' }, root, silent, 'slot');
	client.session = { userId: '123', accessToken: 'FAKE' };
	client.tokenData = { userId: '123', accessToken: 'FAKE', authorize: 'FAKE-AUTH' };
	client.xlinkIdentity.acquire = () => new Promise(done => {
		resolve = done;
	});
	client.xlinkIdentity.release = async () => {};
	const pending = client.startTransport(config, Buffer.from([1])); await client.stopTransport();
	resolve(identity); await pending; assert.equal(connected, false);
});

test('authenticated heartbeat preserves the 180-second interval and shutdown cancels it', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	const tcp = new TcpClient(silent);
	const socket = new SocketDouble(); tcp.socket = socket; tcp.authenticated = true;
	tcp.startHeartbeat();
	t.mock.timers.tick(179999); assert.equal(socket.writes.length, 0);
	t.mock.timers.tick(1); assert.equal(socket.writes[0].toString('hex'), 'd300000000');
	await tcp.disconnect(); t.mock.timers.tick(180000); assert.equal(socket.writes.length, 1);
});

function platformFixture(root) {
	const events = new Map(); const registered = [];
	const api = { hap: { uuid: { generate: value => value } }, user: { storagePath: () => root },
		on: (event, callback) => events.set(event, callback) };
	const instance = new CyncAppPlatform(silent, { username: 'test@example.invalid', password: 'fake' }, api);
	// Registration adapter isolates HomeKit service construction; use real discovery traversal.
	instance.configurePrimaryAccessory = (mesh, device) => {
		const accessory = { UUID: device.device_id, context: { cyncAccountUserId: '123' } };
		registered.push(accessory); instance.accessories.push(accessory);
	};
	return { instance, events, registered };
}

for (const failure of ['unavailable', 'rejected', 'identity']) {
	test(`REST discovery registers accessories before ${failure} Xlink and does not retry cloud login`, async t => {
		const root = await directory(t); const { instance, registered } = platformFixture(root);
		const h = harness(t, socket => socket.emit('data', frame(0x18, [3, 0])));
		let restLogins = 0;
		instance.client.ensureLoggedIn = async () => {
			restLogins++; return true;
		};
		const device = { device_id: 'fixture', name: 'Fixture', device_type: 99999 };
		const cloud = { meshes: [{ id: 'fixture-home', devices: [device] }] };
		instance.client.loadConfiguration = async () => cloud;
		instance.client.getSessionSnapshot = () => ({ userId: '123' });
		instance.tcpClient = h.tcp;
		instance.client.startTransport = async () => {
			assert.equal(registered.length, 1);
			if (failure === 'rejected') {
				return h.tcp.connect(login(), cloud);
			}
			if (failure === 'identity') {
				throw new XlinkIdentityError();
			}
			throw new Error('synthetic unavailable');
		};
		await instance.loadCync();
		assert.equal(registered.length, 1); assert.equal(restLogins, 1);
		assert.equal(instance.startupRetryTimer, null);
		assert.equal(h.tcp.authenticated, false);
		const before = h.sockets[0]?.writes.length ?? 0;
		h.tcp.writeSocket(Buffer.from([1]), 'test command'); await h.tcp.requestMeshState();
		assert.equal(h.sockets[0]?.writes.length ?? 0, before);
	});
}

test('platform restores a bound authorize-only token and authenticates SDK transport without requesting a legacy blob', async t => {
	const root = await directory(t); const { instance } = platformFixture(root); const h = harness(t);
	const store = new CyncTokenStore(root);
	const saved = { accountEmail: 'test@example.invalid', userId: '123', accessToken: 'FAKE-REST',
		authorize: 'FAKE-AUTH', expiresAt: Date.now() + 86400000 };
	await store.save(saved);
	let restores = 0;
	const cfg = { restoreSession(access, user) {
		assert.equal(access, saved.accessToken); assert.equal(user, saved.userId); restores++;
	},
	async getCloudConfig() {
		return config;
	} };
	instance.client = new CyncClient(cfg, h.tcp, { username: saved.accountEmail, password: 'fake' }, root, silent,
		platformResourceScope({ name: 'migration' }));
	t.after(() => instance.client.stopTransport()); t.after(() => instance.client.stopTokenRefresh());
	instance.client.getLanLoginCode = () => assert.fail('legacy blob getter must not be a startup prerequisite');
	await instance.loadCync();
	assert.equal(restores, 1); assert.equal(h.tcp.authenticated, true);
	assert.equal(instance.client.tokenData.lanLoginCode, undefined);
	assert.equal((await store.load()).lanLoginCode, undefined);
	assert.equal(h.sockets[0].writes[0].subarray(12, 21).toString('ascii'), saved.authorize);
	assert.equal(instance.startupRetryTimer, null);
});

test('stable scope survives recreation and reversed platform/child initialization without rotating existing resources', async t => {
	const root = await directory(t);
	const configs = [{ name: 'A' }, { name: 'B' }, { name: 'ignored', _bridge: { username: 'AA:BB:CC:DD:EE:FF' } }];
	const expected = new Map();
	for (const cfg of configs) {
		const scope = platformResourceScope(cfg); const store = new XlinkResourceStore(root, scope);
		expected.set(scope, await store.acquire()); await store.release();
	}
	for (const cfg of [...configs].reverse()) {
		const scope = platformResourceScope(cfg); const store = new XlinkResourceStore(root, scope);
		assert.equal(await store.acquire(), expected.get(scope)); await store.release();
	}
	assert.equal(platformResourceScope(configs[0]), 'main:A:0');
	assert.equal(platformResourceScope({ _bridge: { username: 'aa:bb:cc:dd:ee:ff' } }), platformResourceScope(configs[2]));
	const one = new XlinkResourceStore(root, platformResourceScope(configs[0]));
	const two = new XlinkResourceStore(root, platformResourceScope(configs[0]));
	assert.equal(await one.acquire(), expected.get('main:A:0'));
	await assert.rejects(two.acquire(), /identity storage/); await one.release();
	assert.equal(await two.acquire(), expected.get('main:A:0')); await two.release();
});

test('legacy occurrence-based duplicate resources block ambiguous migration without modifying either identity', async t => {
	const root = await directory(t); const base = new XlinkResourceStore(root, 'main:duplicate:0');
	const duplicate = new XlinkResourceStore(root, 'main:duplicate:1');
	const oldResource = await base.acquire(); await base.release();
	await duplicate.acquire(); await duplicate.release();
	const contents = await Promise.all([readFile(base.file, 'utf8'), readFile(duplicate.file, 'utf8')]);
	await assert.rejects(new XlinkResourceStore(root, platformResourceScope({ name: 'duplicate' })).acquire(), /identity storage/);
	assert.deepEqual(await Promise.all([readFile(base.file, 'utf8'), readFile(duplicate.file, 'utf8')]), contents);
	assert.equal(JSON.parse(contents[0]).resource, oldResource);
});


test('transport legacy recovery accepts only the verified account cache and leaves saved material intact', async t => {
	const root = await directory(t); const packets = [];
	const tcp = { applyLanTopology() {}, onDeviceUpdate() {}, async connect(packet) {
		packets.push(Buffer.from(packet));
	}, async disconnect() {} };
	const client = new CyncClient(new ConfigClient(silent), tcp, { username: 'test', password: 'fake' }, root, silent);
	t.after(() => client.stopTransport());
	client.session = { accessToken: 'FAKE-REST', userId: '123' };
	const legacy = user => Buffer.from(ConfigClient.buildLanLoginCode(user, 'FAKE-AUTH')).toString('base64');
	client.tokenData = { userId: '123', accessToken: 'FAKE-REST', lanLoginCode: legacy('456') };
	await assert.rejects(client.startTransport(config), /authorization unavailable/); assert.equal(packets.length, 0);
	client.tokenData.lanLoginCode = legacy('123');
	await client.startTransport(config); assert.equal(packets.length, 1);
	assert.equal(packets[0].subarray(12, 21).toString('ascii'), 'FAKE-AUTH');
	assert.equal(client.tokenData.lanLoginCode, legacy('123'));
});
