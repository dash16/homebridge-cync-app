import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from './helpers/state-replay.mjs';

const write = (atMs, characteristic, value, device = 'a') => ({ atMs, kind: 'write', device, characteristic, value });
const settle = (atMs, send, kind = 'resolve') => ({ atMs, kind, send });
const checkpoint = (atMs, name) => ({ atMs, kind: 'checkpoint', name });
const lan = (atMs, update, device = 'a') => ({ atMs, kind: 'lan', device, update });
const device = (id = 'a', lastNonZeroBrightness = 8, ct = false) => ({
	id, deviceType: 101, state: { on: false, brightness: 0, lastNonZeroBrightness,
		colorActive: !ct, ...(ct ? { colorTemperature: 300 } : { rgb: { r: 255, g: 0, b: 0 } }) },
});
const fixture = (name, events, devices = [device()]) => ({
	schemaVersion: 2, scenarioId: 'SR-55-99', name,
	disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
	provenance: { kind: 'synthetic', source: 'https://github.com/dash16/homebridge-cync-app/issues/55',
		timing: 'Adversarial setter/transport ordering; no captured hardware timeline.' },
	devices, controlledTransport: true, events: events.map((event, order) => ({ ...event, order })),
	checks: [], expectedFailures: [],
});

for (const ct of [false, true]) {
	const mode = ct ? 'CT' : 'RGB';
	test(`issue55 ${mode}: legitimate restoration retains brightness, commands and timing`, async t => {
		const { final } = await replay(t, fixture(`normal ${mode}`, [
			write(0, 'On', true), settle(50, 0), settle(700, 1), checkpoint(701, 'done'),
		], [device('a', 8, ct)]));
		assert.deepEqual(final.sends.map(({ kind, atMs }) => ({ kind, atMs })),
			[{ kind: 'power', atMs: 50 }, { kind: ct ? 'ct' : 'brightness', atMs: 550 }]);
		assert.equal(ct ? final.sends[1].args[0].brightnessPct : final.sends[1].args[0], 8);
		if (ct) {
			assert.equal(final.sends[1].args[0].mired, 300);
		}
		assert.equal(final.devices.a.cache.on, true);
		assert.equal(final.devices.a.cache.brightness, 8);
		assert.equal(final.devices.a.cache.lastNonZeroBrightness, 8);
		assert.equal(final.operations[0].status, 'resolved');
		assert.equal(final.publications.length, 0);
	});
	test(`issue55 ${mode}: late restore cannot overwrite newer explicit OFF or publish characteristics`, async t => {
		const { checkpoints, final } = await replay(t, fixture(`superseded ${mode}`, [
			write(0, 'On', true), settle(50, 0), write(600, 'On', false), write(600, 'Brightness', 0),
			settle(650, 2), checkpoint(699, 'before-completion'), settle(700, 1), checkpoint(701, 'done'),
		], [device('a', 8, ct)]));
		assert.equal(final.devices.a.cache.powerCommandId, 3);
		assert.equal(final.devices.a.cache.on, false);
		assert.equal(final.devices.a.getters.On, false);
		assert.equal(final.devices.a.cache.brightness, 0);
		assert.equal(final.devices.a.cache.lastNonZeroBrightness, 8);
		assert.deepEqual(final.devices.a, checkpoints['before-completion'].devices.a);
		assert.deepEqual(final.publications, checkpoints['before-completion'].publications);
		assert.equal(final.sends.length, 3);
	});
	test(`issue55 ${mode}: rejected restoration does not apply success state`, async t => {
		const { checkpoints, final } = await replay(t, fixture(`rejected ${mode}`, [
			write(0, 'On', true), settle(50, 0), lan(600, { brightnessPct: 25 }),
			checkpoint(699, 'before-rejection'), settle(700, 1, 'reject'), checkpoint(701, 'done'),
		], [device('a', 8, ct)]));
		assert.equal(final.operations[0].status, 'rejected');
		assert.equal(final.devices.a.cache.brightness, 25);
		assert.equal(final.devices.a.cache.lastNonZeroBrightness, 25);
		assert.deepEqual(final.devices.a, checkpoints['before-rejection'].devices.a);
		assert.deepEqual(final.publications, checkpoints['before-rejection'].publications);
		assert.equal(final.sends.length, 2);
	});
}

test('issue55: OFF before restoration starts cancels the pending restore', async t => {
	const { final } = await replay(t, fixture('cancel before start', [
		write(0, 'On', true), settle(50, 0), write(100, 'On', false), write(100, 'Brightness', 0),
		settle(150, 1), checkpoint(1000, 'done'),
	]));
	assert.equal(final.sends.length, 2);
	assert.equal(final.devices.a.cache.on, false);
	assert.equal(final.devices.a.cache.brightness, 0);
});

test('issue55: rapid ON/OFF/ON keeps the new generation and its own legitimate restore', async t => {
	const { checkpoints, final } = await replay(t, fixture('rapid ON OFF ON', [
		write(0, 'On', true), settle(50, 0), write(600, 'On', false), write(600, 'Brightness', 0), settle(650, 2),
		lan(655, { on: false, brightnessPct: 0, lastNonZeroBrightnessPct: 25 }), write(660, 'On', true), settle(710, 3),
		checkpoint(799, 'new-on'), settle(800, 1), checkpoint(801, 'old-completion'),
		settle(1250, 4), checkpoint(1251, 'done'),
	]));
	assert.equal(checkpoints['new-on'].devices.a.cache.powerCommandId, 4);
	assert.deepEqual(checkpoints['old-completion'].devices.a, checkpoints['new-on'].devices.a);
	assert.equal(checkpoints['old-completion'].devices.a.cache.brightness, 25);
	assert.equal(checkpoints['old-completion'].devices.a.cache.lastNonZeroBrightness, 25);
	assert.equal(final.devices.a.cache.on, true);
	assert.equal(final.devices.a.cache.brightness, 25);
	assert.equal(final.sends[4].kind, 'brightness');
	assert.equal(final.sends[4].atMs, 1210);
	assert.equal(final.sends[4].args[0], 25);
	assert.equal(final.sends.length, 5);
});

test('issue55: simulated reconnect with observed OFF needs no new command generation', async t => {
	const { checkpoints, final } = await replay(t, fixture('disconnect and observed OFF', [
		write(0, 'On', true), settle(50, 0), { atMs: 560, kind: 'disconnect' }, { atMs: 600, kind: 'reconnect' },
		lan(610, { on: false, brightnessPct: 0, lastNonZeroBrightnessPct: 42 }), checkpoint(699, 'observed-off'),
		settle(700, 1), checkpoint(701, 'done'),
	]));
	assert.equal(final.devices.a.cache.powerCommandId, 1);
	assert.equal(final.devices.a.cache.on, false);
	assert.equal(final.devices.a.cache.brightness, 0);
	assert.equal(final.devices.a.cache.lastNonZeroBrightness, 42);
	assert.deepEqual(final.devices.a, checkpoints['observed-off'].devices.a);
	assert.deepEqual(final.publications, checkpoints['observed-off'].publications);
	assert.equal(final.sends.length, 2);
});

test('issue55: rejection of an old restore leaves newer OFF state intact', async t => {
	const { checkpoints, final } = await replay(t, fixture('rejection after OFF', [
		write(0, 'On', true), settle(50, 0), write(600, 'On', false), write(600, 'Brightness', 0),
		settle(650, 2), checkpoint(699, 'new-off'), settle(700, 1, 'reject'), checkpoint(701, 'done'),
	]));
	assert.equal(final.operations[0].status, 'rejected');
	assert.equal(final.devices.a.cache.on, false);
	assert.equal(final.devices.a.cache.brightness, 0);
	assert.deepEqual(final.devices.a, checkpoints['new-off'].devices.a);
	assert.deepEqual(final.publications, checkpoints['new-off'].publications);
	assert.equal(final.sends.length, 3);
});

test('issue55: grouped devices independently discard and complete restorations', async t => {
	const { checkpoints, final } = await replay(t, fixture('group independence', [
		write(0, 'On', true, 'a'), write(0, 'On', true, 'b'), settle(50, 0), settle(50, 1),
		write(600, 'On', false, 'a'), write(600, 'Brightness', 0, 'a'), settle(650, 4), settle(700, 3),
		checkpoint(749, 'before-a'), settle(750, 2), checkpoint(751, 'done'),
	], [device('a', 8), device('b', 25)]));
	assert.equal(final.devices.a.cache.on, false);
	assert.equal(final.devices.a.cache.brightness, 0);
	assert.equal(final.devices.b.cache.on, true);
	assert.equal(final.devices.b.cache.brightness, 25);
	assert.equal(final.devices.b.cache.lastNonZeroBrightness, 25);
	assert.deepEqual(final.devices, checkpoints['before-a'].devices);
	assert.deepEqual(final.publications, checkpoints['before-a'].publications);
	assert.equal(final.sends.length, 5);
});
