import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from './helpers/state-replay.mjs';

const write = (atMs, characteristic, value) => ({ atMs, kind: 'write', device: 'a', characteristic, value });
const lan = (atMs, update) => ({ atMs, kind: 'lan', device: 'a', update });
const checkpoint = (atMs, name) => ({ atMs, kind: 'checkpoint', name });
const resolve = (atMs, send) => ({ atMs, kind: 'resolve', send });
const fixture = events => ({
	schemaVersion: 2, scenarioId: 'SR-55-98', name: 'Observed OFF during brightness ownership',
	disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
	provenance: { kind: 'synthetic', timing: 'Controlled offline method completion; packet origin and physical power unconfirmed.' },
	devices: [{ id: 'a', deviceType: 101, state: { on: true, brightness: 40, lastNonZeroBrightness: 40 } }],
	controlledTransport: true, events: events.map((event, order) => ({ ...event, order })), checks: [], expectedFailures: [],
});
const state = snapshot => {
	const { cache, getters } = snapshot.devices.a;
	return [cache.on, cache.brightness, cache.lastNonZeroBrightness, getters.On, getters.Brightness];
};
const publication = (atMs, characteristic, value) => ({ atMs, device: 'a', characteristic, value });

for (const [characteristic, value, kind] of [['Hue', 120, 'rgb'], ['ColorTemperature', 300, 'ct']]) {
	test(`LAN OFF retains bounded brightness ownership for subsequent ${characteristic}`, async t => {
		const { checkpoints: c, final } = await replay(t, fixture([
			write(0, 'Brightness', 100), checkpoint(1, 'accepted'), checkpoint(51, 'in-flight'),
			lan(100, { brightnessPct: 8 }), checkpoint(101, 'held'),
			lan(120, { on: false }), checkpoint(121, 'off'),
			write(150, characteristic, value), checkpoint(151, 'appearance'), checkpoint(201, 'sent'),
			resolve(300, 0), checkpoint(301, 'released'), resolve(400, 1), checkpoint(401, 'done'),
		]));
		for (const name of ['accepted', 'in-flight', 'held']) {
			assert.deepEqual(state(c[name]), [true, 100, 100, true, 100], name);
			assert.deepEqual(c[name].publications, [], name);
		}
		assert.equal(c.accepted.sends.length, 0);
		assert.deepEqual(c['in-flight'].sends[0], {
			id: 0, atMs: 50, kind: 'brightness', device: 'a', args: [100, 101, { colorActive: true, rgb: undefined }],
			connected: true, status: 'pending',
		});
		assert.deepEqual(state(c.off), [false, 100, 100, false, 100]);
		assert.deepEqual(c.off.publications, [publication(120, 'On', false)]);
		assert.equal(c.off.sends[0].status, 'pending');
		assert.deepEqual(state(c.appearance), [true, 100, 100, true, 100]);
		// Existing color setters optimistically update cache, not the On HAP value.
		assert.equal(c.appearance.devices.a.values.On, false);
		assert.deepEqual(c.appearance.publications, c.off.publications);
		assert.equal(c.appearance.sends.length, 1);
		assert.deepEqual(state(c.sent), state(c.appearance));
		assert.equal(c.sent.sends[0].status, 'pending');
		assert.equal(c.sent.sends[1].atMs, 200);
		assert.equal(c.sent.sends[1].kind, kind);
		assert.deepEqual(c.sent.sends[1].args, kind === 'rgb'
			? [{ r: 0, g: 255, b: 0 }, 100, 101]
			: [{ mired: 300, brightnessPct: 100, ctMinMired: 153, ctMaxMired: 500, invertTone: true }, 101]);
		assert.deepEqual(state(c.released), [true, 8, 8, true, 8]);
		assert.equal(c.released.devices.a.values.On, false);
		assert.equal(c.released.devices.a.cache.colorActive, kind === 'rgb');
		assert.deepEqual(c.released.publications, [publication(120, 'On', false), publication(300, 'Brightness', 8)]);
		assert.equal(c.released.sends[1].status, 'pending');
		assert.deepEqual(state(final), state(c.released));
		assert.deepEqual(final.publications, c.released.publications);
		assert.equal(final.sends.length, 2);
		assert.ok(final.operations.every(operation => operation.status === 'resolved'));
	});
}

for (const zero of [false, true]) {
	test(`LAN OFF${zero ? ' with zero' : ' alone'} stays OFF through brightness completion without a new local write`, async t => {
		const { checkpoints: c, final } = await replay(t, fixture([
			write(0, 'Brightness', 100), lan(100, { brightnessPct: 8 }),
			lan(120, zero ? { on: false, brightnessPct: 0 } : { on: false }), checkpoint(121, 'off'),
			resolve(300, 0), checkpoint(301, 'released'), lan(350, { brightnessPct: 25 }), checkpoint(351, 'external'),
		]));
		assert.deepEqual(state(c.off), [false, 100, 100, false, 100]);
		assert.deepEqual(c.off.publications, [publication(120, 'On', false)]);
		assert.deepEqual(state(c.released), [false, zero ? 0 : 8, 8, false, 8]);
		assert.deepEqual(c.released.publications, [publication(120, 'On', false), publication(300, 'Brightness', 8)]);
		assert.deepEqual(state(final), [false, 25, 25, false, 25]);
		assert.deepEqual(final.publications, [...c.released.publications, publication(350, 'Brightness', 25)]);
		assert.equal(final.sends.length, 1);
	});
}
