/* global structuredClone */
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFixture } from './helpers/state-replay-fixture.mjs';
import { replay } from './helpers/state-replay.mjs';

const seed = () => ({
	schemaVersion: 2, scenarioId: 'SR-55-99', name: 'validation',
	disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
	provenance: { kind: 'synthetic', timing: 'schema validation, no measured hardware' },
	devices: [{ id: 'a', state: {} }], controlledTransport: true,
	events: [
		{ atMs: 0, order: 0, kind: 'write', device: 'a', characteristic: 'On', value: true },
		{ atMs: 50, order: 0, kind: 'resolve', send: 0 },
		{ atMs: 100, order: 0, kind: 'checkpoint', name: 'end' },
	], checks: [{ checkpoint: 'end', path: 'devices.a.cache.on', value: true }], expectedFailures: [],
});
const invalid = [
	['missing event payload', f => delete f.events[0].value],
	['unexpected event payload', f => {
		f.events[0].send = 0;
	}],
	['wrong power type', f => {
		f.events[0].value = 1;
	}],
	['unknown characteristic', f => {
		f.events[0].characteristic = 'NotACharacteristic';
	}],
	['brightness out of range', f => {
		Object.assign(f.events[0], { characteristic: 'Brightness', value: 101 });
	}],
	['negative hue', f => {
		Object.assign(f.events[0], { characteristic: 'Hue', value: -1 });
	}],
	['infinite hue', f => {
		Object.assign(f.events[0], { characteristic: 'Hue', value: Infinity });
	}],
	['NaN saturation', f => {
		Object.assign(f.events[0], { characteristic: 'Saturation', value: NaN });
	}],
	['string brightness', f => {
		Object.assign(f.events[0], { characteristic: 'Brightness', value: '50' });
	}],
	['zero raw CT', f => {
		Object.assign(f.events[0], { characteristic: 'ColorTemperature', value: 0 });
	}],
	['unknown device', f => {
		f.events[0].device = 'other';
	}],
	['fractional timestamp', f => {
		f.events[0].atMs = 0.5;
	}],
	['too-long timeline', f => {
		f.events[2].atMs = 60001;
	}],
	['negative order', f => {
		f.events[0].order = -1;
	}],
	['unknown event kind', f => {
		f.events[0].kind = 'invented';
	}],
	['checkpoint extra payload', f => {
		f.events[2].device = 'a';
	}],
	['duplicate device', f => {
		f.devices.push(structuredClone(f.devices[0]));
	}],
	['fractional device type', f => {
		f.devices[0].deviceType = 101.5;
	}],
	['out-of-range initial brightness', f => {
		f.devices[0].state.brightness = -1;
	}],
	['unknown initial state field', f => {
		f.devices[0].state.generation = 1;
	}],
	['invalid initial last nonzero brightness', f => {
		f.devices[0].state.lastNonZeroBrightness = 0;
	}],
	['invalid initial boolean', f => {
		f.devices[0].state.colorActive = 'false';
	}],
	['wrong transport flag', f => {
		f.controlledTransport = 'true';
	}],
	['completion without controlled mode', f => {
		f.controlledTransport = false;
	}],
	['negative send reference', f => {
		f.events[1].send = -1;
	}],
	['fractional send reference', f => {
		f.events[1].send = 0.5;
	}],
	['string send reference', f => {
		f.events[1].send = '0';
	}],
	['unsafe send reference', f => {
		f.events[1].send = Number.MAX_SAFE_INTEGER + 1;
	}],
	['completion before requests', f => {
		f.events.shift();
	}],
	['resolve then reject same reference', f => {
		f.events.push({ atMs: 101, order: 0, kind: 'reject', send: 0 });
	}],
	['unknown assertion checkpoint', f => {
		f.checks[0].checkpoint = 'other';
	}],
	['negative tolerance', f => {
		Object.assign(f.checks[0], { value: 1, tolerance: -1 });
	}],
	['non-numeric tolerance target', f => {
		f.checks[0].tolerance = 0.1;
	}],
	['infinite tolerance', f => {
		Object.assign(f.checks[0], { value: 1, tolerance: Infinity });
	}],
	['non-finite expected value', f => {
		f.checks[0].value = NaN;
	}],
	['missing expected value', f => delete f.checks[0].value],
	['reserved assertion path', f => {
		f.checks[0].path = 'devices.constructor';
	}],
	['invalid scenario ID', f => {
		f.scenarioId = 'renamed';
	}],
	['incorrect contract disposition', f => {
		f.disposition = 'expected-contract-failure';
	}],
	['incorrect comparison classification', f => {
		f.comparison = 'intentional-pr52-white-mode-change';
	}],
	['missing revision profiles', f => {
		f.disposition = 'intentional-revision-difference'; f.comparison = 'intentional-pr52-white-mode-change';
	}],
];
for (const [label, update] of [
	['empty LAN', {}], ['string LAN power', { on: 'false' }], ['negative LAN brightness', { brightnessPct: -1 }],
	['zero last nonzero LAN brightness', { lastNonZeroBrightnessPct: 0 }], ['non-finite CT', { colorTemperatureMired: Infinity }],
	['missing RGB channel', { rgb: { r: 1, g: 2 } }], ['extra RGB channel', { rgb: { r: 1, g: 2, b: 3, a: 255 } }],
	['fractional RGB', { rgb: { r: 0.5, g: 2, b: 3 } }], ['overflow RGB', { rgb: { r: 256, g: 2, b: 3 } }],
	['fabricated origin', { origin: 'homekit' }], ['fabricated generation', { generation: 1 }],
]) {
	invalid.push([label, f => {
		f.events[0] = { atMs: 0, order: 0, kind: 'lan', device: 'a', update };
		f.events.splice(1, 1); // Remove completion so an unrelated missing request cannot mask the payload error.
	}]);
}

test('fixture schema rejects malformed payloads and unsafe completion declarations', async t => {
	validateFixture(seed());
	for (const [name, mutate] of invalid) {
		await t.test(name, () => {
			const fixture = seed();
			mutate(fixture);
			assert.throws(() => validateFixture(fixture), assert.AssertionError);
		});
	}
});

test('raw CT clamp probes and canonical numeric endpoints remain valid', () => {
	const fixture = seed();
	fixture.events[0] = { atMs: 0, order: 0, kind: 'lan', device: 'a', update: {
		on: false, brightnessPct: 0, lastNonZeroBrightnessPct: 100, rgb: { r: 0, g: 255, b: 125 }, colorTemperatureMired: 900,
	} };
	fixture.events.splice(1, 1);
	fixture.devices[0].state = { hue: 360, saturation: 0, brightness: 100, colorTemperature: 100 };
	validateFixture(fixture);
});

test('promoted passing contracts preserve valid, unique IDs and explicit disposition', () => {
	const fixture = seed();
	fixture.disposition = 'passing-contract';
	fixture.passingContracts = [{ contractId: 'SR-55-99-C1', checkpoint: 'end', description: 'promoted assertion',
		checks: [{ path: 'devices.a.cache.on', value: true }] }];
	validateFixture(fixture);
	assert.throws(() => validateFixture({ ...fixture, disposition: 'characterization-only' }), assert.AssertionError);
	assert.throws(() => validateFixture({ ...fixture, passingContracts: 'invalid' }), assert.AssertionError);
	assert.throws(() => validateFixture({ ...fixture, disposition: 'expected-contract-failure',
		expectedFailures: structuredClone(fixture.passingContracts) }), assert.AssertionError);
});

test('replay validates completion references against actual produced pending calls', async t => {
	for (const [name, mutate, expected] of [
		['completion before send exists', f => {
			f.events[1].atMs = 0; f.events[1].order = 1;
		}, /unknown\/future send/],
		['unknown produced index', f => {
			f.events[1].send = 999;
		}, /unknown\/future send/],
		['already rejected disconnected call', f => {
			f.events.unshift({ atMs: 0, order: 0, kind: 'disconnect' }); f.events[1].order = 1;
		}, /not pending/],
		['controlled call never completed', f => {
			f.events.splice(1, 1);
		}, /explicitly settle controlled sends/],
	]) {
		await t.test(name, async context => {
			const fixture = seed();
			mutate(fixture);
			// Static validation cannot predict setter batching without duplicating it.
			validateFixture(fixture);
			await assert.rejects(() => replay(context, fixture), expected);
		});
	}
});
