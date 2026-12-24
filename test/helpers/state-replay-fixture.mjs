import assert from 'node:assert/strict';

const own = (value, key) => Object.hasOwn(value, key);
const record = value => {
	assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected an object');
};
const fields = (value, allowed, required = allowed) => {
	record(value);
	assert.ok(Object.keys(value).every(key => allowed.includes(key)), 'unexpected payload field');
	assert.ok(required.every(key => own(value, key)), 'missing payload field');
};
const text = (value, maximum = 2048) => assert.ok(typeof value === 'string' && value.trim().length > 0 && value.length <= maximum);
const number = (value, minimum, maximum, integer = false) => {
	assert.ok(typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum,
		`expected a finite number in [${minimum}, ${maximum}]`);
	if (integer) {
		assert.ok(Number.isSafeInteger(value), 'expected a safe integer');
	}
};
const boolean = value => assert.equal(typeof value, 'boolean');
const identifier = value => {
	assert.ok(typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value), 'invalid identifier');
	assert.ok(!['constructor', 'prototype'].includes(value), 'reserved identifier');
};
const rgb = value => {
	fields(value, ['r', 'g', 'b']);
	for (const channel of Object.values(value)) {
		number(channel, 0, 255, true);
	}
};
const ranges = {
	on: boolean, colorActive: boolean,
	brightness: value => number(value, 0, 100), brightnessPct: value => number(value, 0, 100),
	lastNonZeroBrightness: value => number(value, 1, 100), lastNonZeroBrightnessPct: value => number(value, 1, 100),
	hue: value => number(value, 0, 360), saturation: value => number(value, 0, 100), rgb,
	// Raw positive CT intentionally permits 100/900 mired clamp probes.
	colorTemperature: value => number(value, 1, 1000), colorTemperatureMired: value => number(value, 1, 1000),
	powerCommandId: value => number(value, 0, Number.MAX_SAFE_INTEGER, true),
};
const validateState = (state, allowed, nonempty = false) => {
	fields(state, allowed, []);
	assert.ok(!nonempty || Object.keys(state).length > 0, 'empty state update');
	for (const [key, value] of Object.entries(state)) {
		ranges[key](value);
	}
};
const jsonValue = value => {
	if (typeof value === 'number') {
		assert.ok(Number.isFinite(value), 'non-finite expected value');
	} else if (Array.isArray(value)) {
		value.forEach(jsonValue);
	} else if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(jsonValue);
	} else {
		assert.ok(value === null || ['string', 'boolean'].includes(typeof value), 'expected a JSON value');
	}
};

export function validateFixture(fixture) {
	fields(fixture, ['schemaVersion', 'scenarioId', 'name', 'disposition', 'comparison', 'provenance', 'devices',
		'controlledTransport', 'events', 'checks', 'expectedFailures', 'passingContracts', 'revisionChecks'],
	['schemaVersion', 'scenarioId', 'name', 'disposition', 'comparison', 'provenance', 'devices', 'events', 'checks', 'expectedFailures']);
	assert.equal(fixture.schemaVersion, 2);
	assert.match(fixture.scenarioId, /^SR-(52|54|55)-\d{2}$/);
	text(fixture.name, 200);
	assert.ok(['characterization-only', 'expected-contract-failure', 'passing-contract', 'intentional-revision-difference']
		.includes(fixture.disposition));
	assert.ok(['same-on-base-and-pr52', 'intentional-pr52-white-mode-change'].includes(fixture.comparison));
	fields(fixture.provenance, ['kind', 'source', 'timing'], ['kind', 'timing']);
	assert.ok(['synthetic', 'reconstructed', 'captured'].includes(fixture.provenance.kind));
	text(fixture.provenance.timing);
	if (own(fixture.provenance, 'source')) {
		text(fixture.provenance.source);
	}
	if (own(fixture, 'controlledTransport')) {
		boolean(fixture.controlledTransport);
	}
	assert.ok(Array.isArray(fixture.devices) && fixture.devices.length > 0 && fixture.devices.length <= 32);
	const ids = new Set();
	for (const device of fixture.devices) {
		fields(device, ['id', 'deviceType', 'state'], ['id']);
		identifier(device.id);
		assert.ok(!ids.has(device.id), 'duplicate device');
		ids.add(device.id);
		if (own(device, 'deviceType')) {
			number(device.deviceType, 0, 65535, true);
		}
		if (own(device, 'state')) {
			validateState(device.state, ['on', 'brightness', 'lastNonZeroBrightness', 'hue', 'saturation', 'rgb',
				'colorActive', 'colorTemperature', 'powerCommandId']);
		}
	}
	const payloads = { write: ['device', 'characteristic', 'value'], lan: ['device', 'update'],
		resolve: ['send'], reject: ['send'], disconnect: [], reconnect: [], checkpoint: ['name'] };
	assert.ok(Array.isArray(fixture.events) && fixture.events.length <= 10_000);
	let previous = [-1, -1];
	let wrote = false;
	const checkpoints = new Set(), completions = new Set();
	for (const event of fixture.events) {
		record(event);
		assert.ok(own(payloads, event.kind), 'unknown event kind');
		fields(event, ['atMs', 'order', 'kind', ...payloads[event.kind]]);
		number(event.atMs, 0, 60_000, true);
		number(event.order, 0, 9999, true);
		assert.ok(event.atMs > previous[0] || (event.atMs === previous[0] && event.order > previous[1]),
			'events must be explicitly ordered; no implicit sorting');
		previous = [event.atMs, event.order];
		if (event.kind === 'write' || event.kind === 'lan') {
			assert.ok(ids.has(event.device), 'unknown device');
		}
		if (event.kind === 'write') {
			const properties = { On: 'on', Brightness: 'brightness', Hue: 'hue', Saturation: 'saturation', ColorTemperature: 'colorTemperature' };
			assert.ok(own(properties, event.characteristic), 'unknown characteristic');
			ranges[properties[event.characteristic]](event.value);
			wrote = true;
		} else if (event.kind === 'lan') {
			validateState(event.update, ['on', 'brightnessPct', 'lastNonZeroBrightnessPct', 'rgb', 'colorTemperatureMired'], true);
		} else if (event.kind === 'resolve' || event.kind === 'reject') {
			assert.equal(fixture.controlledTransport, true, 'completion requires controlled transport');
			number(event.send, 0, Number.MAX_SAFE_INTEGER, true);
			assert.ok(wrote, 'completion precedes all requests');
			assert.ok(!completions.has(event.send), 'duplicate completion reference');
			completions.add(event.send);
			// Actual existence, send time and pending status are checked during replay,
			// against real setter output, not a second simulation of command batching.
		} else if (event.kind === 'checkpoint') {
			identifier(event.name);
			assert.ok(!checkpoints.has(event.name), 'duplicate checkpoint');
			checkpoints.add(event.name);
		}
	}
	const check = (item, withCheckpoint) => {
		fields(item, ['path', 'value', 'tolerance', ...(withCheckpoint ? ['checkpoint'] : [])],
			['path', 'value', ...(withCheckpoint ? ['checkpoint'] : [])]);
		assert.ok(typeof item.path === 'string' && item.path.length <= 256 &&
			/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(item.path), 'invalid assertion path');
		assert.ok(!item.path.split('.').some(key => ['constructor', 'prototype'].includes(key)), 'reserved assertion path');
		jsonValue(item.value);
		if (withCheckpoint) {
			assert.ok(checkpoints.has(item.checkpoint), 'unknown checkpoint');
		}
		if (own(item, 'tolerance')) {
			number(item.tolerance, 0, Number.MAX_VALUE);
			assert.equal(typeof item.value, 'number', 'tolerance requires a numeric expected value');
		}
	};
	assert.ok(Array.isArray(fixture.checks));
	fixture.checks.forEach(item => check(item, true));
	assert.ok(Array.isArray(fixture.expectedFailures));
	const passingContracts = fixture.passingContracts ?? [];
	assert.ok(Array.isArray(passingContracts));
	const contracts = new Set();
	for (const gap of [...fixture.expectedFailures, ...passingContracts]) {
		fields(gap, ['contractId', 'checkpoint', 'description', 'checks']);
		assert.ok(typeof gap.contractId === 'string' && gap.contractId.startsWith(`${fixture.scenarioId}-C`) &&
			/^-C[1-9]\d*$/.test(gap.contractId.slice(fixture.scenarioId.length)), 'invalid contract ID');
		assert.ok(!contracts.has(gap.contractId), 'duplicate contract ID');
		contracts.add(gap.contractId);
		assert.ok(checkpoints.has(gap.checkpoint), 'unknown contract checkpoint');
		text(gap.description, 400);
		assert.ok(Array.isArray(gap.checks) && gap.checks.length > 0);
		gap.checks.forEach(item => check(item, false));
	}
	assert.equal(fixture.disposition === 'expected-contract-failure', fixture.expectedFailures.length > 0,
		'contract disposition and assertions disagree');
	assert.equal(fixture.disposition === 'passing-contract', fixture.expectedFailures.length === 0 && passingContracts.length > 0,
		'passing contract disposition and assertions disagree');
	const different = fixture.disposition === 'intentional-revision-difference';
	assert.equal(fixture.comparison === 'intentional-pr52-white-mode-change', different, 'comparison classification disagrees');
	assert.equal(own(fixture, 'revisionChecks'), different, 'revision difference requires both profiles');
	if (different) {
		fields(fixture.revisionChecks, ['base', 'pr52']);
		for (const checks of Object.values(fixture.revisionChecks)) {
			assert.ok(Array.isArray(checks) && checks.length > 0);
			checks.forEach(item => check(item, true));
		}
	}
}
