import assert from 'node:assert/strict';
import { appendFile, readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import process from 'node:process';
import { URL } from 'node:url';
import { assertChecks, replay, validateFixture } from './helpers/state-replay.mjs';

const directory = new URL('./fixtures/state-replay/', import.meta.url);
const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort();
const inventory = await Promise.all(files.map(async file => ({
	file, fixture: JSON.parse(await readFile(new URL(file, directory), 'utf8')),
})));
const baselines = new Map(), contracts = new Map(), passingContracts = new Map();
const expectedContractIds = ['SR-54-01-C1', 'SR-54-04-C1', 'SR-55-02-C1', 'SR-55-05-C1', 'SR-55-05-C2'];
const promotedContractIds = ['SR-55-04-C1', 'SR-55-10-C1'];
// This branch includes PR52; keep the explicit base profile for historical comparisons.
const revision = process.env.CYNC_REPLAY_REVISION ?? 'pr52';
assert.ok(['base', 'pr52'].includes(revision), 'unknown revision expectation');

for (const { fixture } of inventory) {
	test(`[${fixture.scenarioId}] baseline characterization: ${fixture.name}`, async t => {
		baselines.set(fixture.scenarioId, 'FAIL');
		const result = await replay(t, fixture);
		for (const check of [...fixture.checks, ...(fixture.revisionChecks?.[revision] ?? [])]) {
			assertChecks(result.checkpoints[check.checkpoint], [check]);
		}
		for (const gap of fixture.expectedFailures) {
			// An unexpected fix fails this baseline: retire its TODO deliberately.
			assert.throws(() => assertChecks(result.checkpoints[gap.checkpoint], gap.checks),
				assert.AssertionError, `expected defect no longer reproduced: ${gap.description}`);
		}
		baselines.set(fixture.scenarioId, 'PASS');
		t.diagnostic(`Baseline PASS; ${fixture.expectedFailures.length} expected contract failures (not passing contracts); ${fixture.comparison}`);
	});
	for (const contract of fixture.passingContracts ?? []) {
		test(`[${contract.contractId}] PASSING CONTRACT: ${contract.description}`, async t => {
			passingContracts.set(contract.contractId, 'FAIL');
			const result = await replay(t, fixture);
			assertChecks(result.checkpoints[contract.checkpoint], contract.checks);
			passingContracts.set(contract.contractId, 'PASS');
		});
	}
	for (const gap of fixture.expectedFailures) {
		test(`[${gap.contractId}] EXPECTED CONTRACT FAILURE (not a pass): ${gap.description}`,
			{ todo: 'Known production contract failure; test infrastructure is not a reconciliation fix' }, async t => {
				contracts.set(gap.contractId, 'ERROR');
				const result = await replay(t, fixture);
				try {
					assertChecks(result.checkpoints[gap.checkpoint], gap.checks);
					contracts.set(gap.contractId, 'UNEXPECTED PASS');
				} catch (error) {
					if (error instanceof assert.AssertionError) {
						contracts.set(gap.contractId, 'EXPECTED FAILURE');
					}
					throw error;
				}
			});
	}
}

test('replay ordering, identity and protocol provenance validation', () => {
	const seed = { schemaVersion: 2, scenarioId: 'SR-55-99', disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
		name: 'validation', provenance: { kind: 'synthetic', timing: 'invented' },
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
		schemaVersion: 2, scenarioId: 'SR-55-99', disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
		name: 'order', provenance: { kind: 'synthetic', timing: 'invented' },
		devices: [{ id: 'a' }], checks: [], expectedFailures: [],
		events: [
			{ atMs: 0, order: 0, kind: 'write', device: 'a', characteristic: 'Brightness', value: 100 },
			{ atMs: 0, order: 1, kind: 'lan', device: 'a', update: { brightnessPct: 8 } },
			{ atMs: 0, order: 2, kind: 'write', device: 'a', characteristic: 'Hue', value: 120 },
			{ atMs: 50, order: 0, kind: 'checkpoint', name: 'sent' },
		],
	};
	const first = await replay(t, fixture);
	assert.equal(first.final.sends[0].args[1], 100);
	assert.equal(first.final.devices.a.cache.brightness, 8); // held report wins after completion
	assert.equal(first.final.publications[0].atMs, 50);
	fixture.events = [
		{ ...fixture.events[1], order: 0 }, { ...fixture.events[0], order: 1 }, ...fixture.events.slice(2),
	];
	const second = await replay(t, fixture);
	assert.equal(second.final.sends[0].args[1], 100);
	assert.equal(second.final.devices.a.cache.brightness, 100);
	assert.equal(second.final.publications[0].atMs, 0); // report preceded accepted intent
});

test('nested async restoration schedules from power completion through a sparse clock advance', async t => {
	const initial = {
		schemaVersion: 2, scenarioId: 'SR-55-99', disposition: 'characterization-only', comparison: 'same-on-base-and-pr52',
		name: 'clock model', provenance: { kind: 'synthetic', timing: 'timer contract, not measured hardware' },
		devices: [{ id: 'a', state: { on: false, brightness: 0, lastNonZeroBrightness: 8 } }],
		checks: [], expectedFailures: [],
	};
	const on = { atMs: 0, order: 0, kind: 'write', device: 'a', characteristic: 'On', value: true };
	const checkpoint = atMs => ({ atMs, order: 0, kind: 'checkpoint', name: `at-${atMs}` });
	// A single bulk tick followed by a microtask drain schedules the inner restore
	// at the wrong time. No fixture event between request and 1000 may rescue it.
	const sparse = await replay(t, { ...initial, events: [on, checkpoint(1000)] });
	assert.deepEqual(sparse.final.sends.map(({ kind, atMs }) => ({ kind, atMs })),
		[{ kind: 'power', atMs: 50 }, { kind: 'brightness', atMs: 550 }]);
	assert.equal(sparse.final.operations[0].settledAtMs, 550);
	const delayed = await replay(t, { ...initial, controlledTransport: true, events: [on,
		{ atMs: 137, order: 0, kind: 'resolve', send: 0 },
		{ atMs: 1000, order: 0, kind: 'resolve', send: 1 }, { ...checkpoint(1000), order: 1 },
	] });
	assert.deepEqual(delayed.final.sends.map(send => send.atMs), [50, 637]);
	assert.equal(delayed.final.operations[0].settledAtMs, 1000);
	const boundary = await replay(t, { ...initial, events: [on, checkpoint(549), checkpoint(550), checkpoint(551)] });
	assert.equal(boundary.checkpoints['at-549'].sends.length, 1);
	assert.equal(boundary.checkpoints['at-550'].sends.length, 2);
	assert.equal(boundary.checkpoints['at-550'].operations[0].settledAtMs, 550);
	assert.equal(boundary.checkpoints['at-551'].sends.length, 2);
});

test('state replay accounting preserves five expected failures and two promoted passing contracts', async t => {
	const baselinePasses = [...baselines.values()].filter(status => status === 'PASS').length;
	const expectedFailures = [...contracts.values()].filter(status => status === 'EXPECTED FAILURE').length;
	const contractPasses = [...passingContracts.values()].filter(status => status === 'PASS').length;
	const summary = [
		`## State replay results (${revision} profile)`, '',
		`Fixture baseline characterizations: **${baselinePasses}/${inventory.length} PASS**.`,
		`Desired contracts: **${expectedFailures}/5 EXPECTED FAILURES (TODO), not passing tests**; ` +
			`**${contractPasses}/2 promoted contracts PASS** (PR56 had seven failures).`,
		'Other support tests and the repository-wide aggregate are reported separately by Node.', '',
		'Comparison classifications below are pinned baseline evidence; this job executes only the selected profile.', '',
		'| Scenario ID | Fixture | Executed baseline | Disposition | Recorded base/PR52 classification |',
		'| --- | --- | --- | --- | --- |',
		...inventory.toSorted((a, b) => a.fixture.scenarioId.localeCompare(b.fixture.scenarioId)).map(({ file, fixture }) =>
			`| ${fixture.scenarioId} | ${file} | ${baselines.get(fixture.scenarioId) ?? 'NOT RUN'} | ` +
			`${fixture.disposition} (${fixture.expectedFailures.length} expected contract failures) | ${fixture.comparison} |`),
		'', 'Expected contract failure IDs:',
		...[...contracts].map(([id, status]) => `- ${id}: ${status} (not a contract pass)`), '',
		'Promoted contract IDs:', ...[...passingContracts].map(([id, status]) => `- ${id}: ${status}`), '',
	].join('\n');
	t.diagnostic(summary);
	if (process.env.GITHUB_STEP_SUMMARY) {
		await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
	}
	assert.equal(new Set(inventory.map(({ fixture }) => fixture.scenarioId)).size, inventory.length, 'duplicate scenario ID');
	const contractIds = inventory.flatMap(({ fixture }) => fixture.expectedFailures.map(gap => gap.contractId));
	const passingIds = inventory.flatMap(({ fixture }) => (fixture.passingContracts ?? []).map(contract => contract.contractId));
	assert.equal(new Set([...contractIds, ...passingIds]).size, contractIds.length + passingIds.length, 'duplicate contract ID');
	assert.equal(inventory.length, 17, 'update the reviewed baseline inventory deliberately');
	assert.deepEqual(contractIds.toSorted(), expectedContractIds, 'unrelated expected failures must remain');
	assert.deepEqual(passingIds.toSorted(), promotedContractIds, 'only the two restoration contracts are promoted');
	assert.equal(baselinePasses, 17);
	assert.equal(expectedFailures, 5);
	assert.equal(contractPasses, 2);
});
