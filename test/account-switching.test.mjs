import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { format } from 'node:util';
import { URL } from 'node:url';
import { CyncClient } from '../dist/cync/cync-client.js';
import { ConfigClient } from '../dist/cync/config-client.js';
import { CyncAppPlatform } from '../dist/platform.js';
import { CyncTokenStore, CyncAccountMismatchError, matchesTokenAccount } from '../dist/cync/token-store.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
const a = { accountEmail: 'a@example.com', userId: '1', accessToken: 'access-a', refreshToken: 'refresh-a' };
const b = { accountEmail: 'b@example.com', userId: '2', accessToken: 'access-b', refreshToken: 'refresh-b' };
async function harness(t, saved = a, email = a.accountEmail, code) {
	const directory = await mkdtemp(join(tmpdir(), 'cync-account-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const store = new CyncTokenStore(directory);
	if (saved) {
		await store.save(saved);
	}
	const calls = { restored: [], login: [], codes: [], disconnects: 0, refreshes: 0, logs: [] };
	let fail = false;
	let active;
	const config = {
		clearSession() {
			active = undefined; 
		},
		restoreSession(token, user) {
			active = user; calls.restored.push([token, user]); 
		},
		async sendTwoFactorCode(email) {
			calls.codes.push(email); 
		},
		async loginWithTwoFactor(email, password, code) {
			calls.login.push([email, password, code]);
			if (fail) {
				throw new Error('test login rejected');
			}
			const value = email.trim().toLowerCase() === a.accountEmail ? a : b;
			return { ...value, raw: {} };
		},
		async refreshAccessToken() {
			calls.refreshes++; return { accessToken: 'rotated' }; 
		},
		async getCloudConfig() {
			return { meshes: [{ id: active === '1' ? 'home-a' : 'home-b', product_id: 'p' }] }; 
		},
		async getDeviceProperties() {
			return { bulbsArray: [] }; 
		},
	};
	const credentials = { username: email, password: 'secret-password', twoFactor: code };
	const logger = Object.fromEntries(Object.keys(log).map(key => [key, (...args) => calls.logs.push(format(...args))]));
	const client = new CyncClient(config, { async disconnect() {
		calls.disconnects++; 
	} }, credentials, directory, logger);
	t.after(() => client.stopTokenRefresh());
	return { store, client, config, calls, credentials, fail(value) {
		fail = value; 
	} };
}

test('bound unchanged account restores without authentication, ignoring case and whitespace', async t => {
	const h = await harness(t, a, ' A@EXAMPLE.COM ');
	assert.equal(await h.client.ensureLoggedIn(), true);
	assert.deepEqual(h.calls.restored, [[a.accessToken, a.userId]]);
	assert.equal(h.calls.login.length, 0);
	assert.equal(matchesTokenAccount(a, 'a+alias@example.com'), false);
});

test('account switch and switch back always authenticate and replace the binding', async t => {
	const h = await harness(t, a, b.accountEmail, 'fresh-code');
	assert.equal(await h.client.ensureLoggedIn(), true);
	assert.equal((await h.store.load()).accountEmail, b.accountEmail);
	assert.deepEqual(h.calls.restored, [[b.accessToken, b.userId]]);
	h.credentials.username = a.accountEmail;
	assert.equal(await h.client.ensureLoggedIn(), true);
	assert.equal((await h.store.load()).accountEmail, a.accountEmail);
	assert.equal(h.calls.login.length, 2);
	assert.equal(h.calls.disconnects, 1);
	assert.match(h.calls.logs.join('\n'), /configured account changed/);
	assert.doesNotMatch(h.calls.logs.join('\n'), /secret-password|fresh-code|access-a|refresh-a|access-b|refresh-b/);
});

test('mismatched overdue credentials are neither restored nor refreshed', async t => {
	const h = await harness(t, { ...a, expiresAt: 1 }, b.accountEmail);
	assert.equal(await h.client.ensureLoggedIn(), false);
	assert.deepEqual(h.calls.restored, []);
	assert.equal(h.calls.refreshes, 0);
	assert.deepEqual(h.calls.codes, [b.accountEmail]);
	assert.equal((await h.store.load()).accessToken, a.accessToken);
	assert.equal(h.client.getSessionSnapshot(), null);
});

test('legacy ownership is never inferred; fresh sign-in binds the authenticated email', async t => {
	const legacy = { ...a };
	delete legacy.accountEmail;
	const h = await harness(t, legacy);
	assert.equal(await h.client.ensureLoggedIn(), false);
	assert.equal((await h.store.load()).accountEmail, undefined);
	assert.deepEqual(h.calls.restored, []);
	h.credentials.twoFactor = 'fresh';
	assert.equal(await h.client.ensureLoggedIn(), true);
	assert.equal((await h.store.load()).accountEmail, a.accountEmail);
});

test('failed switched-account login never falls back; corrected credentials recover', async t => {
	const h = await harness(t, a, b.accountEmail, 'fresh');
	h.fail(true);
	await assert.rejects(h.client.ensureLoggedIn(), /test login rejected/);
	assert.equal(h.client.getSessionSnapshot(), null);
	assert.deepEqual(h.calls.restored, []);
	assert.equal((await h.store.load()).accountEmail, a.accountEmail);
	h.fail(false);
	assert.equal(await h.client.ensureLoggedIn(), true);
	assert.equal((await h.store.load()).userId, b.userId);
});

test('switch resets discovery/topology caches; fresh discovery only loads the new account', async t => {
	const h = await harness(t);
	await h.client.ensureLoggedIn();
	assert.equal((await h.client.loadConfiguration()).meshes[0].id, 'home-a');
	h.client.homeDevices = { 'home-a': ['old-device'] };
	h.client.homeControllers = { 'home-a': [1] };
	h.client.switchIdToHomeId = { 1: 'home-a' };
	h.client.unsupportedPropertiesProductIds.add('old-product');
	h.credentials.username = b.accountEmail;
	h.credentials.twoFactor = 'fresh';
	await h.client.ensureLoggedIn();
	assert.equal(h.client.cloudConfig, null);
	assert.deepEqual(h.client.homeDevices, {});
	assert.deepEqual(h.client.homeControllers, {});
	assert.deepEqual(h.client.switchIdToHomeId, {});
	assert.equal(h.client.unsupportedPropertiesProductIds.size, 0);
	assert.equal((await h.client.loadConfiguration()).meshes[0].id, 'home-b');
});

test('stale refresh cannot adopt another account, including the same email with another user ID', async t => {
	const h = await harness(t);
	for (const replacement of [b, { ...a, userId: b.userId }]) {
		await h.store.save(replacement);
		await assert.rejects(h.store.refresh(a, async () => assert.fail('must not exchange credentials')), CyncAccountMismatchError);
		assert.equal((await h.store.load()).userId, b.userId);
	}
});

test('scheduled refresh stops on account replacement or sign-out without applying new credentials', async t => {
	for (const replacement of [b, null]) {
		const h = await harness(t);
		await h.client.ensureLoggedIn();
		if (replacement) {
			await h.store.save(replacement);
		} else {
			await h.store.clear();
		}
		await h.client.runScheduledTokenRefresh();
		assert.equal(h.client.getSessionSnapshot(), null);
		assert.equal(h.calls.refreshes, 0);
		assert.equal(h.calls.restored.length, 1);
		assert.equal(h.calls.disconnects, 1);
	}
});

test('sign-in cannot overwrite a concurrent sign-out or newly authenticated session', async t => {
	const h = await harness(t);
	await h.store.clear();
	await assert.rejects(h.store.saveAuthenticatedSession(a, b), /changed during sign-in/);
	assert.equal(await h.store.load(), null);
	await h.store.save(b);
	await assert.rejects(h.store.saveAuthenticatedSession(null, a), /changed during sign-in/);
	assert.equal((await h.store.load()).accountEmail, b.accountEmail);
});

async function uiServer(t) {
	const h = await harness(t);
	const source = (await readFile(new URL('../homebridge-ui/server.js', import.meta.url), 'utf8'))
		.replace(/^import .*;\n/gm, '').replace('(() => new CyncUiServer())();', 'globalThis.Server = CyncUiServer;');
	const context = { HomebridgePluginUiServer: class {}, ConfigClient, format, CyncTokenStore,
		isRefreshTokenRejected: () => false, matchesTokenAccount, CyncAccountMismatchError,
		getCyncApkDeviceProfile() {}, console: log };
	vm.runInNewContext(source, context);
	const server = Object.create(context.Server.prototype);
	server.tokenStore = h.store;
	server.configClient = new ConfigClient(log);
	server.configLogger = log;
	return { ...h, server };
}

test('UI status and discovery reject mismatched and legacy accounts before network access', async t => {
	const { server, store } = await uiServer(t);
	assert.equal((await server.handleStatus({ email: a.accountEmail })).hasToken, true);
	assert.equal((await server.handleStatus({ email: b.accountEmail })).accountChanged, true);
	assert.equal((await server.handleDevices({ email: b.accountEmail })).ok, false);
	await assert.rejects(server.restoreCloudSession(b.accountEmail), CyncAccountMismatchError);
	await store.save({ userId: '1', accessToken: 'legacy' });
	assert.equal((await server.handleStatus({ email: a.accountEmail })).legacySession, true);
	await assert.rejects(server.restoreCloudSession(a.accountEmail), CyncAccountMismatchError);
});

test('UI discovery uses matching account, rejects in-flight account changes, and sign-out clears memory', async t => {
	const { server, store } = await uiServer(t);
	const active = [];
	t.mock.method(ConfigClient.prototype, 'getCloudConfig', async function () {
		active.push(this.getSessionSnapshot().userId);
		return { meshes: [] };
	});
	assert.equal((await server.handleDevices({ email: a.accountEmail })).ok, true);
	assert.deepEqual(active, [a.userId]);
	t.mock.method(ConfigClient.prototype, 'getCloudConfig', async () => {
		await store.save(b);
		return { meshes: [] };
	});
	assert.equal((await server.handleDevices({ email: a.accountEmail })).ok, false);
	server.configClient.restoreSession('secret', '2');
	await server.handleSignOut();
	assert.equal(server.configClient.getSessionSnapshot().accessToken, null);
	assert.equal(await store.load(), null);
});

test('shared device identity is independent of account; switching does not erase show configuration', async () => {
	const api = { hap: { uuid: { generate: value => `uuid:${value}` } } };
	const instance = Object.create(CyncAppPlatform.prototype);
	instance.api = api;
	const device = { device_id: '123', name: 'Shared light', raw: { deviceType: 101 } };
	const mesh = { id: 'home' };
	const before = instance.resolvePlatformDevice(mesh, device);
	const after = instance.resolvePlatformDevice(mesh, { ...device, name: 'Renamed light' });
	assert.equal(before.uuid, after.uuid);
	const html = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
	const updates = [];
	const values = new Map();
	const element = key => {
		if (!values.has(key)) {
			values.set(key, { value: '', disabled: false, addEventListener(event, fn) {
				this[event] = fn; 
			} });
		}
		return values.get(key);
	};
	const showConfig = [{ deviceId: '123', lightShowIndexes: [1] }];
	let config = [{ username: a.accountEmail, password: 'secret', deviceShowConfigs: showConfig }];
	const context = { console: log, document: { getElementById: element }, homebridge: {
		getPluginConfig: async () => config,
		updatePluginConfig: async value => {
			updates.push(value); config = value; 
		},
		request: async path => path === '/status' ? { ok: true, hasToken: true } : { ok: false, devices: [] },
		showSpinner() {}, hideSpinner() {}, toast: { success() {}, error() {} },
		addEventListener(event, fn) {
			this.ready = fn; 
		},
	} };
	// Run the real UI handlers with minimal DOM/Homebridge doubles.
	vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], context);
	await context.homebridge.ready();
	await element('cyncSignOutBtn').click();
	assert.ok(updates.length);
	assert.deepEqual(config[0].deviceShowConfigs, showConfig);
});

test('platform discards previous account appearance state while retaining cached accessory objects', async () => {
	const events = new Map();
	const api = { hap: {}, user: { storagePath: () => '/unused' }, on: (event, fn) => events.set(event, fn) };
	const instance = new CyncAppPlatform(log, { username: b.accountEmail, password: 'secret' }, api);
	const shared = { UUID: 'stable-shared', context: { cyncAccountUserId: a.userId, cync: { deviceId: 'shared', on: true } } };
	const oldOnly = { UUID: 'stable-old', context: { cyncAccountUserId: a.userId, cync: { deviceId: 'old-only' } } };
	instance.accessories.push(shared, oldOnly);
	instance.client.ensureLoggedIn = async () => true;
	instance.client.loadConfiguration = async () => ({ meshes: [{ id: 'shared-home', devices: [] }] });
	instance.client.getSessionSnapshot = () => ({ userId: b.userId });
	instance.client.getLanLoginCode = () => new Uint8Array();
	instance.discoverDevices = () => {
		assert.equal(shared.context.cync, undefined);
		assert.equal(oldOnly.context.cync, undefined);
		assert.equal(instance.accessories[0], shared);
		assert.equal(shared.UUID, 'stable-shared');
	};
	await instance.loadCync();
	assert.equal(shared.context.cyncAccountUserId, b.userId);
	assert.equal(instance.startupRetryTimer, null);
});

test('2FA errors preserve status/code without logging credentials or raw response text', async t => {
	const output = [];
	const logger = Object.fromEntries(Object.keys(log).map(key => [key, (...args) => output.push(format(...args))]));
	const client = new ConfigClient(logger);
	for (const response of [
		new globalThis.Response(JSON.stringify({ error: { code: 4001379, msg: 'invalid code secret-password secret-code' },
			access_token: 'secret-token' }), { status: 400 }),
		new globalThis.Response('secret-password secret-token', { status: 502 }),
		new globalThis.Response(JSON.stringify({ access_token: 'secret-token' }), { status: 200 }),
	]) {
		t.mock.method(globalThis, 'fetch', async () => response);
		await assert.rejects(client.loginWithTwoFactor('email@example.com', 'secret-password', 'secret-code'), error => {
			assert.doesNotMatch(error.message, /secret-password|secret-code|secret-token/);
			if (response.status === 400) {
				assert.equal(error.status, 400);
				assert.equal(error.code, 4001379);
			}
			return true;
		});
	}
	assert.doesNotMatch(output.join('\n'), /secret-password|secret-code|secret-token/);
});
