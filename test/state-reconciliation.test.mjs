import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import process from 'node:process';
import { URL } from 'node:url';
import { assertChecks, replay, validateFixture } from './helpers/state-replay.mjs';

const directory = new URL('./fixtures/state-replay/', import.meta.url);
const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort();
const revision = process.env.CYNC_REPLAY_REVISION ?? 'base';
assert.ok(['base', 'pr52'].includes(revision), 'unknown revision expectation');

for (const file of files) {
	const fixture = JSON.parse(await readFile(new URL(file, directory), 'utf8'));
	test(`state replay baseline: ${fixture.name}`, async t => {
		const result = await replay(t, fixture);
		for (const check of [...fixture.checks, ...(fixture.revisionChecks?.[revision] ?? [])]) {
			assertChecks(result.checkpoints[check.checkpoint], [check]);
		}
		for (const gap of fixture.expectedFailures) {
			// An unexpected fix fails this baseline: retire its TODO deliberately.
			assert.throws(() => assertChecks(result.checkpoints[gap.checkpoint], gap.checks),
				assert.AssertionError, `expected defect no longer reproduced: ${gap.description}`);
		}
	});
	for (const gap of fixture.expectedFailures) {
		test(`state contract pending: ${gap.description}`, { todo: 'Production reconciliation intentionally unchanged' }, async t => {
			const result = await replay(t, fixture);
			assertChecks(result.checkpoints[gap.checkpoint], gap.checks);
		});
	}
}

test('replay ordering, identity and protocol provenance validation', () => {
	const seed = { schemaVersion: 1, name: 'validation', provenance: { kind: 'synthetic', timing: 'invented' },
		devices: [{ id: 'a' }], events: [], checks: [], expectedFailures: [] };
	assert.throws(() => validateFixture({ ...seed, events: [
		{ atMs: 0, order: 1, kind: 'checkpoint', name: 'a' },
		{ atMs: 0, order: 1, kind: 'checkpoint', name: 'b' },
	] }));
	assert.throws(() => validateFixture({ ...seed, events: [
		{ atMs: 0, order: 0, kind: 'lan', device: 'missing', update: {} },
	] }));
	assert.throws(() => validateFixture({ ...seed, events: [
		{ atMs: 0, order: 0, kind: 'lan', device: 'a', update: { generation: 123 } },
	] }));
});

test('replays produce identical timelines on repeated execution', async t => {
	const fixture = JSON.parse(await readFile(new URL('55-inflight-restore.json', directory), 'utf8'));
	const first = await replay(t, fixture);
	const second = await replay(t, fixture);
	assert.deepEqual(second, first);
});

test('same-time fixture order reaches the real cache and batching path', async t => {
	const fixture = {
		schemaVersion: 1, name: 'order', provenance: { kind: 'synthetic', timing: 'invented' },
		devices: [{ id: 'a' }], checks: [], expectedFailures: [],
		events: [
			{ atMs: 0, order: 0, kind: 'write', device: 'a', characteristic: 'Brightness', value: 100 },
			{ atMs: 0, order: 1, kind: 'lan', device: 'a', update: { brightnessPct: 8 } },
			{ atMs: 0, order: 2, kind: 'write', device: 'a', characteristic: 'Hue', value: 120 },
			{ atMs: 50, order: 0, kind: 'checkpoint', name: 'sent' },
		],
	};
	const first = await replay(t, fixture);
	assert.equal(first.final.sends[0].args[1], 8);
	fixture.events = [
		{ ...fixture.events[1], order: 0 }, { ...fixture.events[0], order: 1 }, ...fixture.events.slice(2),
	];
	const second = await replay(t, fixture);
	assert.equal(second.final.sends[0].args[1], 100);
});
