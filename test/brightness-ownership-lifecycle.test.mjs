import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { TcpClient } from '../dist/cync/tcp-client.js';
import { CyncAppPlatform } from '../dist/platform.js';
import {
	beginBrightnessOwnership, finishBrightnessOwnership, observeBrightness, requestedBrightness,
} from '../dist/cync/brightness-ownership.js';

const silent = { info() {}, warn() {}, debug() {}, error() {} };
const drain = async () => {
	for (let index = 0; index < 32; index++) {
		await Promise.resolve();
	}
};
class SocketDouble extends EventEmitter {
	destroyed = false;
	write() {
		return true;
	}
	destroy() {
		this.destroyed = true;
		this.emit('close', false);
	}
}

for (const event of ['close', 'error', 'disconnect', 'reset']) {
	test(`actual TCP ${event} path invalidates platform brightness ownership without changing queue state`, async t => {
		t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
		const meta = { brightness: 40, lastNonZeroBrightness: 40 };
		const publications = [];
		beginBrightnessOwnership(meta, 100, value => publications.push(value));
		meta.brightness = 100; meta.lastNonZeroBrightness = 100;
		observeBrightness(meta, { brightnessPct: 8 });
		const platform = Object.create(CyncAppPlatform.prototype);
		platform.deviceIdToAccessory = new Map([['a', { context: { cync: meta } }]]);
		const client = new TcpClient(silent);
		let release;
		const gate = new Promise(resolve => {
			release = resolve;
		});
		const blocked = client.enqueueCommand('a', () => gate);
		await drain();
		const originalQueues = client.commandChains;
		const originalTail = originalQueues.get('a');
		assert.ok(originalTail);
		client.onConnectionInvalidated(() => {
			throw new Error('synthetic observer failure');
		});
		client.onConnectionInvalidated(() => platform.invalidateBrightnessOwners());
		const socket = new SocketDouble();
		client.socket = socket; client.authenticated = true;
		client.attachSocketListeners(socket);
		assert.equal(meta.brightness, 100);
		if (event === 'disconnect') {
			await client.disconnect();
		} else if (event === 'reset') {
			client.resetCommandSessionState('offline lifecycle test');
		} else {
			socket.emit(event, event === 'close' ? false : new Error('synthetic socket failure'));
		}
		assert.equal(meta.brightness, 8);
		assert.equal(requestedBrightness(meta), undefined);
		assert.deepEqual(publications, [8]);
		assert.equal(client.commandChains, originalQueues);
		assert.equal(client.commandChains.get('a'), originalTail);
		release();
		await blocked;
		await drain();
		assert.equal(client.commandChains.size, 0);
		await client.disconnect();
	});
}

test('a real non-send void completion releases ownership without claiming brightness confirmation', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	const meta = { brightness: 40, lastNonZeroBrightness: 40 };
	const token = beginBrightnessOwnership(meta, 100, () => {});
	meta.brightness = 100;
	observeBrightness(meta, { brightnessPct: 8 });
	const client = new TcpClient(silent); // No configuration: cannot open a socket.
	await client.setBrightness('synthetic-a', 100).finally(() => finishBrightnessOwnership(meta, token));
	assert.equal(client.socket, null);
	assert.equal(requestedBrightness(meta), undefined);
	assert.equal(meta.brightness, 8);
});

test('expiry does not cancel queued TCP work; actual late delivery and completion cannot reclaim newer ownership', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	const client = new TcpClient(silent);
	const writes = [];
	client.config = { meshes: [] }; client.authenticated = true;
	client.socket = { destroyed: false, write: packet => writes.push({ atMs: Date.now(), packet }) };
	client.ensureConnected = async () => true;
	client.findDevice = () => ({ switch_controller: 123, mesh_id: 1 });
	client.switchIdToHomeId = new Map([[123, 'home']]);
	client.scheduleMeshStateRefresh = () => {};
	let release;
	const gate = new Promise(resolve => {
		release = resolve;
	});
	const head = client.enqueueCommand('a', () => gate);
	const meta = { brightness: 40, lastNonZeroBrightness: 40 };
	const old = beginBrightnessOwnership(meta, 100, () => {});
	meta.brightness = 100; meta.lastNonZeroBrightness = 100;
	observeBrightness(meta, { brightnessPct: 8 });
	let completed = false;
	const operation = client.setBrightness('a', 100).finally(() => {
		finishBrightnessOwnership(meta, old); completed = true;
	});
	await drain();
	t.mock.timers.tick(29999); await drain();
	assert.equal(meta.brightness, 100);
	t.mock.timers.tick(1); await drain();
	assert.equal(meta.brightness, 8);
	assert.equal(completed, false);
	assert.equal(writes.length, 0);
	t.mock.timers.tick(1);
	const current = beginBrightnessOwnership(meta, 60, () => {});
	meta.brightness = 60;
	observeBrightness(meta, { brightnessPct: 14 });
	release(); await head; await drain();
	assert.equal(writes.length, 1);
	assert.equal(writes[0].atMs, 30001);
	assert.equal(writes[0].packet[32], 100); // Existing combo packet brightness byte.
	t.mock.timers.tick(300); await operation;
	assert.equal(completed, true);
	assert.equal(meta.brightness, 60);
	assert.equal(requestedBrightness(meta), 60);
	finishBrightnessOwnership(meta, current);
	assert.equal(meta.brightness, 14);
	client.resetCommandSessionState('offline cleanup');
});

test('partial observations preserve normal remembered-brightness ordering on release', () => {
	const meta = { brightness: 40, lastNonZeroBrightness: 40 };
	const publications = [];
	const token = beginBrightnessOwnership(meta, 100, value => publications.push(value));
	meta.brightness = 100; meta.lastNonZeroBrightness = 100;
	observeBrightness(meta, { brightnessPct: 8 });
	observeBrightness(meta, { lastNonZeroBrightnessPct: 25 });
	assert.equal(meta.lastNonZeroBrightness, 100);
	finishBrightnessOwnership(meta, token);
	assert.deepEqual(meta, { brightness: 8, lastNonZeroBrightness: 25 });
	assert.deepEqual(publications, [8]);
	assert.equal(observeBrightness(meta, { brightnessPct: 0, lastNonZeroBrightnessPct: 17 }), 17);
	assert.deepEqual(meta, { brightness: 0, lastNonZeroBrightness: 17 });
});

test('no-feedback expiry drops ownership without inventing confirmation or blocking the next observation', t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	const meta = { brightness: 40, lastNonZeroBrightness: 40 };
	const publications = [];
	const token = beginBrightnessOwnership(meta, 100, value => publications.push(value));
	meta.brightness = 100; meta.lastNonZeroBrightness = 100;
	t.mock.timers.tick(30000);
	assert.equal(requestedBrightness(meta), undefined);
	assert.deepEqual(publications, []);
	assert.equal(observeBrightness(meta, { brightnessPct: 8 }), 8);
	finishBrightnessOwnership(meta, token);
	assert.equal(meta.brightness, 8);
});

test('idle brightness observation validation and clamping preserve existing behavior', () => {
	const meta = { brightness: 40, lastNonZeroBrightness: 40 };
	assert.equal(observeBrightness(meta, { brightnessPct: NaN, lastNonZeroBrightnessPct: Infinity }), undefined);
	assert.deepEqual(meta, { brightness: 40, lastNonZeroBrightness: 40 });
	assert.equal(observeBrightness(meta, { brightnessPct: 101.2 }), 100);
	assert.deepEqual(meta, { brightness: 100, lastNonZeroBrightness: 100 });
	assert.equal(observeBrightness(meta, { brightnessPct: -2, lastNonZeroBrightnessPct: 0 }), 1);
	assert.deepEqual(meta, { brightness: 0, lastNonZeroBrightness: 1 });
});
