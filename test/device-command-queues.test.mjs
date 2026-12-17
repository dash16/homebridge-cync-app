import assert from 'node:assert/strict';
import test from 'node:test';
import { clearTimeout } from 'node:timers';
import { TcpClient } from '../dist/cync/tcp-client.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
async function flush() {
	for (let i = 0; i < 50; i++) {
		await Promise.resolve();
	}
}
function setup(t) {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const client = new TcpClient(log);
	const packets = [];
	client.config = { meshes: [{ devices: [1, 2].map(id =>
		({ device_id: String(id), mesh_id: id, switch_controller: 123 })) }] };
	client.authenticated = true;
	client.ensureConnected = async () => true;
	client.scheduleMeshStateRefresh = () => {};
	client.getControllerCandidates = () => [123, 456];
	client.socket = { destroyed: false, write: packet => packets.push(packet) };
	t.after(() => client.resetCommandSessionState('test cleanup'));
	return { client, packets };
}

test('different bulbs send together; a second command to the same bulb waits 300ms', async t => {
	const { client, packets } = setup(t);
	const commands = [client.setSwitchState('1', { on: true }),
		client.setColorTemperature('1', { mired: 300, brightnessPct: 50 }),
		client.setSwitchState('2', { on: true })];
	await flush();
	assert.deepEqual(packets.map(p => p.readUInt16LE(26)), [1, 2]);
	assert.equal(new Set([...client.pendingPowerCommands.values()].map(p => p.seq)).size, 2);
	t.mock.timers.tick(299);
	await flush();
	assert.equal(packets.length, 2);
	t.mock.timers.tick(1);
	await flush();
	assert.deepEqual(packets.map(p => p.readUInt16LE(26)), [1, 2, 1]);
	t.mock.timers.tick(300);
	await Promise.all(commands);
	await flush();
	assert.equal(client.commandChains.size, 0);
});

test('controller rejection retries stay ahead of later writes to that bulb', async t => {
	const { client, packets } = setup(t);
	const commands = [client.setSwitchState('1', { on: true }),
		client.setSwitchState('1', { on: false }), client.setSwitchState('2', { on: true })];
	await flush();
	// Simulate the matching transport rejection callback at 250ms, retaining
	// the full rejection window while another bulb has already sent.
	t.mock.timers.tick(250);
	const [key, pending] = [...client.pendingPowerCommands.entries()].find(([, p]) => p.deviceId === '1');
	clearTimeout(pending.confirmationTimer);
	client.pendingPowerCommands.delete(key);
	pending.resolve(false);
	await flush();
	assert.equal(packets.length, 3);
	assert.equal(packets[2].readUInt32BE(5), 456);
	assert.equal(packets[2][31], 1);
	t.mock.timers.tick(300);
	await flush();
	assert.equal(packets.length, 4);
	assert.equal(packets[3][31], 0);
	t.mock.timers.tick(300);
	await Promise.all(commands);
});

test('a failed command rejects its caller without blocking either device queue', async () => {
	const client = new TcpClient(log);
	const calls = [];
	let rejectFirst;
	const first = client.enqueueCommand('1', () => new Promise((_, reject) => {
		rejectFirst = reject;
	}));
	const failed = assert.rejects(first, /send failed/);
	const second = client.enqueueCommand('1', async () => calls.push('same'));
	const other = client.enqueueCommand('2', async () => calls.push('other'));
	await other;
	assert.deepEqual(calls, ['other']);
	rejectFirst(new Error('send failed'));
	await Promise.all([failed, second]);
	await flush();
	assert.deepEqual(calls, ['other', 'same']);
	assert.equal(client.commandChains.size, 0);
});
