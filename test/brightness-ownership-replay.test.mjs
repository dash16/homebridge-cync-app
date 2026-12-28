import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from './helpers/state-replay.mjs';

const write = (atMs, characteristic, value, device = 'a') => ({ atMs, kind: 'write', device, characteristic, value });
const lan = (atMs, brightnessPct, device = 'a') => ({ atMs, kind: 'lan', device, update: { brightnessPct } });
const settle = (atMs, send, kind = 'resolve') => ({ atMs, kind, send });
const checkpoint = (atMs, name) => ({ atMs, kind: 'checkpoint', name });
const fixture = (events, ids = ['a']) => ({
	schemaVersion: 2, scenarioId: 'SR-55-99', name: 'bounded brightness ownership',
	disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
	provenance: { kind: 'synthetic', timing: 'Controlled software lifecycle; no hardware settling measurement.' },
	devices: ids.map(id => ({ id, deviceType: 101, state: { on: true, brightness: 40, lastNonZeroBrightness: 40 } })),
	controlledTransport: true, events: events.map((event, order) => ({ ...event, order })), checks: [], expectedFailures: [],
});
const sentBrightness = send => send.kind === 'rgb' ? send.args[1] : send.kind === 'ct' ? send.args[0].brightnessPct : send.args[0];

for (const [characteristic, value, mode] of [['Hue', 120, true], ['Saturation', 50, true], ['Saturation', 0, false], ['ColorTemperature', 300, false]]) {
	test(`brightness owner protects pre-flush ${characteristic}=${value} calculation`, async t => {
		const { checkpoints, final } = await replay(t, fixture([
			write(0, 'Brightness', 100), lan(10, 8), write(20, characteristic, value), checkpoint(49, 'batch'),
			checkpoint(60, 'active'), settle(100, 0), checkpoint(101, 'terminal'),
		]));
		assert.equal(checkpoints.batch.devices.a.cache.brightness, 100);
		assert.equal(checkpoints.active.devices.a.cache.lastNonZeroBrightness, 100);
		assert.equal(sentBrightness(final.sends[0]), 100);
		assert.equal(final.sends[0].atMs, 50);
		assert.equal(final.devices.a.cache.colorActive, mode);
		assert.equal(final.devices.a.cache.brightness, 8);
		assert.equal(final.publications[0].atMs, 100);
	});
	test(`brightness owner protects in-flight ${characteristic}=${value}; external authority returns immediately`, async t => {
		const { checkpoints, final } = await replay(t, fixture([
			write(0, 'Brightness', 100), lan(100, 8), write(150, characteristic, value), checkpoint(201, 'active'),
			settle(300, 0), checkpoint(301, 'released'), lan(350, 25), settle(400, 1), checkpoint(401, 'done'),
		]));
		assert.equal(checkpoints.active.devices.a.cache.brightness, 100);
		assert.equal(sentBrightness(final.sends[1]), 100);
		assert.equal(checkpoints.released.devices.a.cache.brightness, 8);
		assert.equal(final.devices.a.cache.brightness, 25);
		assert.equal(final.devices.a.cache.lastNonZeroBrightness, 25);
		assert.equal(final.devices.a.cache.colorActive, mode);
		assert.equal(final.sends.length, 2);
	});
}

test('normal completion with no observation releases intent; subsequent external dim is accepted', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), settle(100, 0), checkpoint(101, 'complete'), lan(110, 8),
		write(150, 'Hue', 120), settle(250, 1), checkpoint(251, 'done'),
	]));
	assert.equal(checkpoints.complete.devices.a.cache.brightness, 100);
	assert.equal(final.devices.a.cache.brightness, 8);
	assert.equal(sentBrightness(final.sends[1]), 8);
});

test('new accepted brightness supersedes old ownership without stale completion cleanup', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(100, 8), write(150, 'Brightness', 60), settle(300, 0),
		checkpoint(301, 'new-owner'), lan(350, 25), settle(400, 1), checkpoint(401, 'done'),
	]));
	assert.equal(checkpoints['new-owner'].devices.a.cache.brightness, 60);
	assert.equal(final.devices.a.cache.brightness, 25);
	assert.equal(final.devices.a.cache.lastNonZeroBrightness, 25);
});

test('OFF/zero releases old ownership; late zero and old completions cannot clear a newer request', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(75, 8), write(100, 'On', false), write(100, 'Brightness', 0),
		checkpoint(151, 'off'), write(200, 'Brightness', 60), lan(275, 25), settle(300, 1), settle(350, 0),
		checkpoint(351, 'new-owner'), settle(400, 2), checkpoint(401, 'done'),
	]));
	assert.equal(checkpoints.off.devices.a.cache.on, false);
	assert.equal(checkpoints.off.devices.a.cache.brightness, 0);
	assert.equal(checkpoints.off.devices.a.cache.lastNonZeroBrightness, 100);
	assert.equal(checkpoints['new-owner'].devices.a.cache.brightness, 60);
	assert.equal(final.devices.a.cache.brightness, 25);
});

test('transport rejection releases held observations and normal external synchronization', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(100, 8), checkpoint(199, 'protected'), settle(200, 0, 'reject'),
		checkpoint(201, 'rejected'), lan(250, 25), checkpoint(251, 'done'),
	]));
	assert.equal(checkpoints.protected.devices.a.cache.brightness, 100);
	assert.equal(checkpoints.rejected.devices.a.cache.brightness, 8);
	assert.equal(final.devices.a.cache.brightness, 25);
	assert.equal(final.operations[0].status, 'rejected');
});

test('real disconnect notification releases old intent; reconnect and old completion cannot clear new intent', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(100, 8), checkpoint(149, 'owned'), { atMs: 150, kind: 'disconnect' },
		checkpoint(151, 'invalidated'), { atMs: 200, kind: 'reconnect' }, write(210, 'Brightness', 60),
		lan(300, 25), settle(350, 0), checkpoint(351, 'new-owner'), settle(400, 1), checkpoint(401, 'done'),
	]));
	assert.equal(checkpoints.owned.devices.a.cache.brightness, 100);
	assert.equal(checkpoints.invalidated.devices.a.cache.brightness, 8);
	assert.equal(checkpoints['new-owner'].devices.a.cache.brightness, 60);
	assert.equal(final.devices.a.cache.brightness, 25);
});

test('grouped devices hold and release independent brightness intent', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100, 'a'), write(0, 'Brightness', 60, 'b'), lan(100, 8, 'a'), lan(100, 25, 'b'),
		write(150, 'Hue', 120, 'a'), write(150, 'ColorTemperature', 300, 'b'), settle(300, 0),
		checkpoint(301, 'a-done'), settle(350, 1), settle(400, 2), settle(400, 3), checkpoint(401, 'done'),
	], ['a', 'b']));
	assert.equal(checkpoints['a-done'].devices.a.cache.brightness, 8);
	assert.equal(checkpoints['a-done'].devices.b.cache.brightness, 60);
	assert.equal(sentBrightness(final.sends[2]), 100);
	assert.equal(sentBrightness(final.sends[3]), 60);
	assert.equal(final.devices.a.cache.brightness, 8);
	assert.equal(final.devices.b.cache.brightness, 25);
});

test('30-second ceiling is fixed across reports and appearance writes; expiry leaves pending transport untouched', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(100, 8), write(10000, 'Hue', 120), write(20000, 'Saturation', 50),
		write(25000, 'ColorTemperature', 300), lan(29998, 8), checkpoint(29999, 'before'),
		checkpoint(30000, 'expiry'), checkpoint(30001, 'after'), lan(30002, 25),
		settle(31000, 0), settle(32000, 1), settle(33000, 2), settle(34000, 3), checkpoint(34001, 'done'),
	]));
	assert.equal(checkpoints.before.devices.a.cache.brightness, 100);
	assert.equal(checkpoints.expiry.devices.a.cache.brightness, 8);
	assert.equal(checkpoints.after.devices.a.cache.brightness, 8);
	assert.equal(checkpoints.expiry.sends[0].status, 'pending');
	assert.equal(checkpoints.expiry.operations[0].status, 'pending');
	assert.equal(final.devices.a.cache.brightness, 25);
	assert.equal(final.sends.length, 4);
	assert.ok(final.sends.every(send => send.status === 'resolved'));
});

test('suppressed companion 100 neither replaces intent nor renews its ceiling', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 60), write(1000, 'On', true), lan(2000, 8), write(10000, 'Brightness', 100),
		checkpoint(29999, 'before'), checkpoint(30000, 'expiry'), checkpoint(30001, 'after'),
		write(30010, 'On', false), write(30010, 'Brightness', 0),
		settle(31000, 0), settle(31100, 1), settle(31200, 2), checkpoint(31601, 'done'),
	]));
	assert.equal(checkpoints.before.devices.a.cache.brightness, 60);
	assert.equal(checkpoints.expiry.devices.a.cache.brightness, 8);
	assert.equal(checkpoints.after.devices.a.cache.brightness, 8);
	assert.equal(final.operations[2].status, 'resolved');
	assert.equal(final.operations[2].settledAtMs, 10000);
	assert.equal(final.devices.a.cache.on, false);
	assert.equal(final.sends.length, 3);
});

test('old acceptance deadline cannot expire a newer accepted brightness request', async t => {
	const { checkpoints, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(100, 8), write(10000, 'Brightness', 60),
		checkpoint(30000, 'old-deadline'), settle(31000, 0), checkpoint(39999, 'before-new'),
		checkpoint(40000, 'new-expiry'), settle(41000, 1), checkpoint(41001, 'done'),
	]));
	assert.equal(checkpoints['old-deadline'].devices.a.cache.brightness, 60);
	assert.equal(checkpoints['before-new'].devices.a.cache.brightness, 60);
	assert.equal(checkpoints['new-expiry'].devices.a.cache.brightness, 8);
	assert.equal(final.devices.a.cache.brightness, 8);
});

for (const terminal of ['resolve', 'reject']) {
	test(`issue 47 white/color batches preserve replacement ownership through old ${terminal}`, async t => {
		const { checkpoints: c, final } = await replay(t, fixture([
			write(0, 'Brightness', 100), lan(75, 8), write(100, 'Brightness', 60),
			write(110, 'Saturation', 0), write(120, 'Hue', 120), checkpoint(151, 'white'),
			settle(200, 0, terminal), lan(210, 25), checkpoint(211, 'replacement'),
			write(220, 'Saturation', 100), write(230, 'Hue', 240), checkpoint(271, 'color'),
			settle(300, 1), checkpoint(301, 'released'), settle(350, 2), checkpoint(351, 'done'),
		]));
		assert.equal(c.white.sends[1].kind, 'ct');
		assert.equal(c.white.sends[1].args[0].mired, 370);
		assert.equal(sentBrightness(c.white.sends[1]), 60);
		assert.equal(c.replacement.devices.a.cache.brightness, 60);
		assert.equal(c.color.sends[2].kind, 'rgb');
		assert.deepEqual(c.color.sends[2].args[0], { r: 0, g: 0, b: 153 });
		assert.equal(sentBrightness(c.color.sends[2]), 60);
		assert.equal(c.released.devices.a.cache.brightness, 25);
		assert.equal(final.devices.a.cache.brightness, 25);
		assert.equal(final.sends.length, 3);
		assert.equal(final.operations[0].status, terminal === 'resolve' ? 'resolved' : 'rejected');
	});
}

test('issue 47 explicit OFF with white discards held brightness through late completion', async t => {
	const { checkpoints: c, final } = await replay(t, fixture([
		write(0, 'Brightness', 100), lan(75, 8), write(100, 'On', false),
		write(110, 'Saturation', 0), write(120, 'Hue', 0), checkpoint(151, 'off'),
		settle(200, 0), checkpoint(201, 'old-complete'), settle(250, 1), checkpoint(251, 'done'),
	]));
	assert.equal(c.off.sends[1].kind, 'ct');
	assert.equal(sentBrightness(c.off.sends[1]), 0);
	for (const snapshot of [c.off, c['old-complete'], final]) {
		assert.equal(snapshot.devices.a.cache.on, false);
		assert.equal(snapshot.devices.a.cache.brightness, 0);
		assert.equal(snapshot.devices.a.cache.lastNonZeroBrightness, 100);
	}
});
