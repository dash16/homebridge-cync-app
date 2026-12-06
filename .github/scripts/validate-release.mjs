import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { fetch, AbortSignal } = globalThis;

export function validateMetadata(pkg) {
	assert.equal(pkg.name, 'homebridge-cync-app', 'Unexpected package name');
	assert.equal(pkg.private, false, 'Package must be public');
	assert.equal(pkg.repository?.type, 'git');
	assert.equal(pkg.repository?.url, 'https://github.com/dash16/homebridge-cync-app.git', 'Unexpected repository');
	assert.equal(pkg.main, 'dist/index.js');
	assert.equal(pkg.tag, undefined, 'Package must not override the distribution tag');
	assert.equal(pkg.publishConfig, undefined, 'Review publishConfig before enabling it');
	const number = '(0|[1-9][0-9]*)';
	assert.equal(pkg.version, pkg.version.trim(), 'Version must not contain whitespace');
	const versionPattern = new RegExp(`^${number}\\.${number}\\.${number}(-beta\\.${number})?$`);
	assert.match(pkg.version, versionPattern, 'Only stable x.y.z and x.y.z-beta.N releases are supported');
	return pkg.version.includes('-beta.') ? 'beta' : 'latest';
}

export function validatePack(pack, pkg) {
	assert.equal(pack.length, 1);
	assert.equal(pack[0].name, pkg.name);
	assert.equal(pack[0].version, pkg.version);
	const files = pack[0].files.map(file => file.path);
	for (const required of [
		'package.json', 'dist/index.js', 'config.schema.json',
		'homebridge-ui/server.js', 'homebridge-ui/public/index.html', 'README.md', 'LICENSE',
	]) {
		assert(files.includes(required), `Missing package file: ${required}`);
	}
	for (const file of files) {
		assert(!/(^|\/)(\.env(?:\..*)?|\.npmrc|\.git|node_modules|.*\.(?:pem|key)|.*\.tgz)(\/|$)/i.test(file), `Unsafe package file: ${file}`);
	}
}

export async function checkAvailability(pkg, fetcher = fetch) {
	// Fetch the existing package, not a version endpoint: network errors and
	// missing packages must never be interpreted as an unpublished version.
	const response = await fetcher(`https://registry.npmjs.org/${pkg.name}`, {
		signal: AbortSignal.timeout(30000), headers: { accept: 'application/json' },
	});
	assert(response.ok, `Registry check failed: HTTP ${response.status}`);
	const metadata = await response.json();
	assert.equal(metadata.name, pkg.name);
	assert(metadata.versions && typeof metadata.versions === 'object' && !Array.isArray(metadata.versions), 'Invalid registry metadata');
	assert(!Object.hasOwn(metadata.versions, pkg.version), `Version ${pkg.version} is already published`);
	console.log(`${pkg.name}@${pkg.version} is unpublished`);
}

async function main() {
	const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
	const tag = validateMetadata(pkg);
	switch (process.argv[2]) {
	case 'metadata': {
		if (process.env.GITHUB_OUTPUT) {
			appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\n`);
		}
		if (process.env.PUBLISH_ENABLED === 'true') {
			assert.equal(process.env.EXPECTED_VERSION, pkg.version, 'Expected version differs from candidate');
			assert.match(process.env.EXPECTED_SHA, /^[0-9a-f]{40}$/, 'Expected full source SHA');
			assert.equal(process.env.EXPECTED_SHA, process.env.GITHUB_SHA, 'Expected SHA differs from dispatch');
		}
		const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
		const summary = [
			`Package: ${pkg.name}`, `Version: ${pkg.version}`, `Distribution tag: ${tag}`, `Source commit: ${sha}`,
			'This summary describes the candidate; publication requires a successful publish step.\n',
		].join('\n\n');
		console.log(summary);
		if (process.env.GITHUB_STEP_SUMMARY) {
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
		}
		break;
	}
	case 'available': {
		await checkAvailability(pkg);
		break;
	}
	case 'pack': {
		// npm pack does not run prepublishOnly: preserve it explicitly before packing.
		execFileSync('npm', ['run', 'prepublishOnly'], { stdio: 'inherit' });
		assert(process.env.RELEASE_DIR, 'RELEASE_DIR must be outside the checkout');
		mkdirSync(process.env.RELEASE_DIR, { recursive: true });
		const packed = execFileSync('npm', ['pack', '--json', '--pack-destination', process.env.RELEASE_DIR], { encoding: 'utf8' });
		const pack = JSON.parse(packed);
		validatePack(pack, pkg);
		renameSync(`${process.env.RELEASE_DIR}/${pack[0].filename}`, `${process.env.RELEASE_DIR}/package.tgz`);
		execFileSync('python3', ['.github/scripts/prepare-artifact.py'], { stdio: 'inherit' });
		break;
	}
	default: throw new Error('Expected metadata, available or pack');
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
