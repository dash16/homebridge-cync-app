import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { checkAvailability, validateMetadata, validatePack } from '../.github/scripts/validate-release.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('release tags accept stable and numbered beta versions only', () => {
	for (const [version, tag] of [['1.2.3', 'latest'], ['0.7.6-beta.5', 'beta'], ['1.0.0-beta.0', 'beta']]) {
		assert.equal(validateMetadata({ ...pkg, version }), tag);
	}
	for (const version of ['1.0.0-rc.1', '1.0.0-alpha.1', '1.0.0-beta', '1.0.0-beta.01', '01.0.0', 'v1.0.0', '1.0.0+build', '1.0.0\n']) {
		assert.throws(() => validateMetadata({ ...pkg, version }));
	}
});

test('release rejects unexpected package identity and publishing overrides', () => {
	for (const change of [
		{ name: 'wrong' }, { private: true }, { tag: 'latest' },
		{ repository: { type: 'git', url: 'https://github.com/other/repo.git' } }, { publishConfig: { tag: 'latest' } },
	]) {
		assert.throws(() => validateMetadata({ ...pkg, ...change }));
	}
});

test('package inspection rejects missing runtime files and credentials', () => {
	const files = [
		'package.json', 'dist/index.js', 'config.schema.json', 'homebridge-ui/server.js',
		'homebridge-ui/public/index.html', 'README.md', 'LICENSE',
	].map(path => ({ path }));
	const pack = [{ name: pkg.name, version: pkg.version, files }];
	validatePack(pack, pkg);
	assert.throws(() => validatePack([{ ...pack[0], files: files.slice(1) }], pkg));
	for (const path of ['.npmrc', '.env', 'nested/.env.local', 'private.key', 'old.tgz']) {
		assert.throws(() => validatePack([{ ...pack[0], files: [...files, { path }] }], pkg));
	}
});


test('registry checks fail closed for duplicates, HTTP errors, bad metadata and network failures', async () => {
	const response = metadata => async () => ({ ok: true, json: async () => metadata });
	await checkAvailability(pkg, response({ name: pkg.name, versions: { '0.0.1': {} } }));
	await assert.rejects(checkAvailability(pkg, response({ name: pkg.name, versions: { [pkg.version]: {} } })));
	await assert.rejects(checkAvailability(pkg, async () => ({ ok: false, status: 503 })));
	await assert.rejects(checkAvailability(pkg, async () => ({ ok: false, status: 404 })));
	await assert.rejects(checkAvailability(pkg, response({ name: pkg.name })));
	await assert.rejects(checkAvailability(pkg, response({ name: 'wrong', versions: {} })));
	await assert.rejects(checkAvailability(pkg, async () => {
		throw new Error('network failed');
	}));
	await assert.rejects(checkAvailability(pkg, async () => ({ ok: true, json: async () => {
		throw new Error('invalid JSON');
	} })));
});

test('artifact verification rejects corruption, substitution and unsafe tar entries', () => {
	execFileSync('python3', ['.github/scripts/test-release-artifact.py'], { stdio: 'pipe' });
});

test('publication selection rejects missing or mismatched version and source SHA', () => {
	const baseEnv = { ...process.env, PUBLISH_ENABLED: 'true', GITHUB_SHA: 'a'.repeat(40),
		EXPECTED_SHA: 'a'.repeat(40), EXPECTED_VERSION: pkg.version };
	const run = changes => execFileSync(process.execPath, ['.github/scripts/validate-release.mjs', 'metadata'],
		{ env: { ...baseEnv, ...changes }, stdio: 'pipe' });
	run({});
	for (const changes of [{ EXPECTED_VERSION: '' }, { EXPECTED_VERSION: '9.9.9' }, { EXPECTED_SHA: '' },
		{ EXPECTED_SHA: 'a'.repeat(7) }, { EXPECTED_SHA: 'b'.repeat(40) }]) {
		assert.throws(() => run(changes));
	}
});
