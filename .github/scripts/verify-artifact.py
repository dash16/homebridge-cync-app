"""Standard-library-only release verifier; mirrored inline in publish.yml."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import tarfile


def require(condition, message):
	if not condition:
		raise ValueError(message)


def inspect_tar(path):
	require(path.is_file() and not path.is_symlink(), 'Missing or linked tarball')
	require(path.stat().st_size <= 50 * 1024 * 1024, 'Oversized tarball')
	files = []
	package = None
	with tarfile.open(path, 'r:gz') as archive:
		members = archive.getmembers()
		require(len(members) <= 10000, 'Too many tar entries')
		require(sum(m.size for m in members) <= 100 * 1024 * 1024, 'Oversized package')
		for member in members:
			parts = PurePosixPath(member.name).parts
			require(member.isfile() and len(parts) > 1 and parts[0] == 'package', 'Unexpected tar entry')
			require(member.name == '/'.join(parts) and '..' not in parts and '\\' not in member.name, 'Unsafe tar path')
			relative = '/'.join(parts[1:])
			require(not re.search(r'(^|/)(\.env(?:\..*)?|\.npmrc|\.git|node_modules|.*\.(?:pem|key|tgz))(/|$)', relative, re.I), 'Unsafe package content')
			require(not member.mode & 0o7000, 'Unsafe tar permissions')
			data = archive.extractfile(member).read()
			files.append({'path': relative, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
			if relative == 'package.json':
				package = json.loads(data)
	paths = [f['path'] for f in files]
	require(len(paths) == len(set(paths)), 'Duplicate tar entry')
	for required in ['package.json', 'dist/index.js', 'config.schema.json', 'homebridge-ui/server.js', 'homebridge-ui/public/index.html', 'README.md', 'LICENSE']:
		require(required in paths, 'Missing required file: ' + required)
	require(package['name'] == 'homebridge-cync-app' and package['private'] is False, 'Unexpected package identity')
	require(package['repository'] == {'type': 'git', 'url': 'https://github.com/dash16/homebridge-cync-app.git'}, 'Unexpected repository')
	require(package['main'] == 'dist/index.js' and 'publishConfig' not in package and 'tag' not in package, 'Unexpected publishing configuration')
	require(re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta\.(0|[1-9][0-9]*))?', package['version']), 'Unsupported version')
	return package, sorted(files, key=lambda f: f['path'])


def verify():
	root = Path(os.environ['RELEASE_DIR'])
	require(root.is_dir() and not root.is_symlink(), 'Missing artifact directory')
	require(sorted(p.name for p in root.iterdir()) == ['package.tgz', 'release.json'], 'Unexpected artifact contents')
	require(not (root / 'release.json').is_symlink(), 'Linked metadata')
	metadata = json.loads((root / 'release.json').read_text())
	sha = os.environ['EXPECTED_SHA']
	version = os.environ['EXPECTED_VERSION']
	require(re.fullmatch('[0-9a-f]{40}', sha), 'Expected full source SHA')
	tag = 'beta' if '-beta.' in version else 'latest'
	expected = {
		'name': 'homebridge-cync-app', 'version': version, 'tag': tag,
		'sha': sha, 'run_id': os.environ['EXPECTED_RUN_ID'],
		'run_attempt': os.environ['EXPECTED_RUN_ATTEMPT'],
		'sha256': os.environ['EXPECTED_SHA256'],
	}
	require(set(metadata) == set(expected) | {'files'}, 'Unexpected metadata fields')
	for key, value in expected.items():
		require(metadata[key] == value, 'Metadata mismatch: ' + key)
	digest = hashlib.sha256((root / 'package.tgz').read_bytes()).hexdigest()
	require(digest == expected['sha256'], 'Tarball checksum mismatch')
	package, files = inspect_tar(root / 'package.tgz')
	require(package['version'] == version and package['name'] == expected['name'], 'Tarball identity mismatch')
	require(metadata['files'] == files, 'Package contents mismatch')
	print(json.dumps(metadata, indent=2))
	if os.environ.get('GITHUB_OUTPUT'):
		with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
			output.write('tag=' + tag + '\n')


if __name__ == '__main__':
	verify()
