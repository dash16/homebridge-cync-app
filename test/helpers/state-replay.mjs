/* global structuredClone */
import assert from 'node:assert/strict';
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL, URL } from 'node:url';

// Select compiled pinned revisions without copying production behavior into this harness.
const root = process.env.CYNC_REPLAY_DIST
	? pathToFileURL(resolve(process.env.CYNC_REPLAY_DIST) + '/') : new URL('../../dist/', import.meta.url);
const { configureCyncLightAccessory } = await import(new URL('cync/cync-light-accessory.js', root));
const { CyncAppPlatform } = await import(new URL('platform.js', root));
const clone = value => structuredClone(value);
const keys = ['On', 'Brightness', 'Hue', 'Saturation', 'ColorTemperature'];
const microtasks = async () => {
	// All current setter/restore promise chains are shorter than this bounded drain.
	for (let index = 0; index < 32; index++) {
		await Promise.resolve();
	}
};

export function validateFixture(fixture) {
	assert.equal(fixture.schemaVersion, 1);
	assert.equal(typeof fixture.name, 'string');
	assert.ok(['synthetic', 'reconstructed', 'captured'].includes(fixture.provenance.kind));
	assert.equal(typeof fixture.provenance.timing, 'string');
	assert.ok(fixture.devices.length > 0);
	const ids = new Set(fixture.devices.map(device => device.id));
	assert.equal(ids.size, fixture.devices.length);
	let previous = [-1, -1];
	const names = new Set();
	for (const event of fixture.events) {
		assert.ok(Number.isInteger(event.atMs) && event.atMs >= 0 && event.atMs <= 60_000);
		assert.ok(Number.isInteger(event.order) && event.order >= 0);
		assert.ok(event.atMs > previous[0] || (event.atMs === previous[0] && event.order > previous[1]),
			'events must be explicitly ordered; no implicit sorting');
		previous = [event.atMs, event.order];
		assert.ok(['write', 'lan', 'resolve', 'reject', 'disconnect', 'reconnect', 'checkpoint'].includes(event.kind));
		if (event.kind === 'write' || event.kind === 'lan') {
			assert.ok(ids.has(event.device));
		}
		if (event.kind === 'write') {
			assert.ok(keys.includes(event.characteristic));
		}
		if (event.kind === 'checkpoint') {
			assert.ok(!names.has(event.name));
			names.add(event.name);
		}
		if (event.kind === 'lan') {
			assert.ok(Object.keys(event.update).every(key =>
				['on', 'brightnessPct', 'lastNonZeroBrightnessPct', 'rgb', 'colorTemperatureMired'].includes(key)),
			'LAN events cannot invent origin/generation metadata');
		}
	}
	for (const check of fixture.checks ?? []) {
		assert.ok(names.has(check.checkpoint));
	}
	for (const gap of fixture.expectedFailures ?? []) {
		assert.ok(names.has(gap.checkpoint));
		assert.ok(gap.checks.length > 0);
	}
}

export function assertChecks(snapshot, checks) {
	for (const { path, value, tolerance } of checks) {
		const actual = path.split('.').reduce((object, key) => object?.[key], snapshot);
		if (tolerance !== undefined) {
			assert.ok(Number.isFinite(actual) && Math.abs(actual - value) <= tolerance,
				`${path}: expected ${value} +/- ${tolerance}, got ${actual}`);
		} else {
			assert.deepEqual(actual, value, path);
		}
	}
}

/** Real setters + real LAN handler; fake HAP/transport only. No sockets or platform constructor. */
export async function replay(t, fixture) {
	validateFixture(fixture);
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	let now = 0;
	let connected = true;
	const sends = [], publications = [], operations = [], lifecycle = [], logs = [];
	const deferred = new Map();
	const devices = new Map();
	const checkpoints = {};
	const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level =>
		[level, (...args) => logs.push({ atMs: now, level, args: clone(args) })]));
	const api = { hap: {
		Characteristic: Object.fromEntries([...keys, 'OutletInUse'].map(key => [key, key])),
		Service: { Lightbulb: 'light', Outlet: 'outlet', Switch: 'switch', Fanv2: 'fan' },
		Categories: { LIGHTBULB: 5 }, HapStatusError: Error,
		HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
	} };
	// TS private methods are ordinary JS prototype methods. Supply only the fields used
	// by the real LAN/show-clearing path, bypassing constructor auth and network startup.
	const platform = Object.create(CyncAppPlatform.prototype);
	Object.assign(platform, { api, log, deviceIdToAccessory: new Map(), deviceLastSeen: new Map(),
		lightShowServicesByDeviceId: new Map(), musicShowServicesByDeviceId: new Map() });
	const transmit = (kind, device, args) => {
		const id = sends.length;
		const send = { id, atMs: now, kind, device, args: clone(args), connected, status: 'pending' };
		sends.push(send);
		if (!connected) {
			send.status = 'rejected';
			return Promise.reject(new Error('synthetic disconnected transport'));
		}
		if (fixture.controlledTransport) {
			return new Promise((resolveSend, rejectSend) => deferred.set(id, { resolveSend, rejectSend, send }));
		}
		send.status = 'resolved';
		send.settledAtMs = now;
		return Promise.resolve();
	};
	const tcpClient = {
		setSwitchState: (id, ...args) => transmit('power', id, args),
		setBrightness: (id, ...args) => transmit('brightness', id, args),
		setColor: (id, ...args) => transmit('rgb', id, args),
		setColorTemperature: (id, ...args) => transmit('ct', id, args),
	};
	for (const spec of fixture.devices) {
		const characteristics = new Map();
		const service = {
			getCharacteristic(key) {
				if (!characteristics.has(key)) {
					characteristics.set(key, {
						onGet(fn) {
							this.get = fn;
							return this;
						},
						onSet(fn) {
							this.set = fn;
							return this;
						},
						setProps() {
							return this;
						},
					});
				}
				return characteristics.get(key);
			},
			updateCharacteristic(key, value) {
				this.getCharacteristic(key).value = value;
				publications.push({ atMs: now, device: spec.id, characteristic: key, value: clone(value) });
				return this;
			},
			testCharacteristic: key => characteristics.has(key),
			removeCharacteristic() {},
		};
		const accessory = { displayName: spec.id, context: { cync: {
			meshId: 'synthetic-home', deviceId: spec.id, on: true, brightness: 100,
			lastNonZeroBrightness: 100, hue: 0, saturation: 100, colorActive: true, ...clone(spec.state),
		} }, getService: key => key === 'light' ? service : undefined };
		const env = { api, log, tcpClient,
			markDeviceSeen: id => platform.markDeviceSeen(id), startPollingDevice() {},
			registerAccessoryForDevice: (id, value) => platform.deviceIdToAccessory.set(id, value),
			isDeviceProbablyOffline: () => false, resolveOfflineOnState: value => value,
			clearActiveShowsForDevice: id => platform.clearActiveShowsForDevice(id),
		};
		configureCyncLightAccessory(env, { id: 'synthetic-home' },
			{ device_id: spec.id, mesh_id: 1, raw: { deviceType: spec.deviceType ?? 101 } }, accessory, spec.id, spec.id);
		devices.set(spec.id, { accessory, service, characteristics });
	}
	const snapshot = () => ({
		atMs: now, connected, sends: clone(sends), publications: clone(publications),
		operations: clone(operations), lifecycle: clone(lifecycle),
		devices: Object.fromEntries([...devices].map(([id, { accessory, characteristics }]) => [id, {
			cache: clone(accessory.context.cync),
			getters: Object.fromEntries(keys.filter(key => characteristics.has(key)).map(key => [key, characteristics.get(key).get()])),
			// value models HAP input/publication; getter values above come from production.
			values: Object.fromEntries([...characteristics].filter(([, item]) => 'value' in item).map(([key, item]) => [key, clone(item.value)])),
		}])),
	});
	try {
		for (const event of fixture.events) {
			// Tick one millisecond at a time so promise continuations schedule nested
			// restore timers at the right virtual instant, even across long advances.
			while (now < event.atMs) {
				now++;
				t.mock.timers.tick(1);
				await microtasks();
			}
			if (event.kind === 'write') {
				const item = devices.get(event.device).characteristics.get(event.characteristic);
				item.value = event.value; // HAP immediately reflects a client write; not a plugin publication.
				const operation = { id: operations.length, atMs: now, device: event.device,
					characteristic: event.characteristic, value: clone(event.value), status: 'pending' };
				operations.push(operation);
				Promise.resolve(item.set(event.value)).then(() => {
					operation.status = 'resolved'; operation.settledAtMs = now;
				}, error => {
					operation.status = 'rejected'; operation.settledAtMs = now; operation.error = error.message;
				});
			} else if (event.kind === 'lan') {
				assert.ok(connected, 'cannot deliver LAN reports through a disconnected fake link');
				platform.handleLanUpdate({ deviceId: event.device, ...clone(event.update) });
			} else if (event.kind === 'resolve' || event.kind === 'reject') {
				const pending = deferred.get(event.send);
				assert.ok(pending, `send ${event.send} is not pending`);
				deferred.delete(event.send);
				pending.send.status = event.kind === 'resolve' ? 'resolved' : 'rejected';
				pending.send.settledAtMs = now;
				if (event.kind === 'resolve') {
					pending.resolveSend();
				} else {
					pending.rejectSend(new Error('synthetic send failure'));
				}
			} else if (event.kind === 'disconnect' || event.kind === 'reconnect') {
				connected = event.kind === 'reconnect';
				lifecycle.push({ atMs: now, kind: event.kind });
				// Deliberately retain in-flight completions for stale-callback races.
				// This is a transport-boundary simulation, not the TCP recovery implementation.
			}
			await microtasks();
			if (event.kind === 'checkpoint') {
				checkpoints[event.name] = snapshot();
			}
		}
		const final = snapshot();
		assert.equal(deferred.size, 0, 'fixture must explicitly settle controlled sends');
		assert.ok(operations.every(operation => operation.status !== 'pending'), 'fixture leaves a setter/restore pending');
		return { checkpoints, final, logs };
	} finally {
		t.mock.timers.reset();
	}
}
