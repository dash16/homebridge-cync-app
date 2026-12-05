"""Record and verify the actual packed bytes before upload (no OIDC permission)."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess

verifier = runpy.run_path('.github/scripts/verify-artifact.py')
root = Path(os.environ['RELEASE_DIR'])
package, files = verifier['inspect_tar'](root / 'package.tgz')
packed_files = {entry['path']: entry['sha256'] for entry in files}
for directory in ['dist', 'homebridge-ui']:
	for path in Path(directory).rglob('*'):
		if path.is_file() and path.suffix in {'.js', '.ts', '.map', '.json', '.html', '.css'}:
			verifier['require'](packed_files.get(str(path)) == hashlib.sha256(path.read_bytes()).hexdigest(), 'Missing or changed runtime asset: ' + str(path))
source = json.loads(Path('package.json').read_text())
verifier['require'](package == source, 'Packed package metadata differs from source')
sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
verifier['require'](sha == os.environ.get('GITHUB_SHA', sha), 'Checkout differs from dispatch SHA')
digest = hashlib.sha256((root / 'package.tgz').read_bytes()).hexdigest()
metadata = {
	'name': package['name'], 'version': package['version'],
	'tag': 'beta' if '-beta.' in package['version'] else 'latest', 'sha': sha,
	'run_id': os.environ.get('GITHUB_RUN_ID', 'local'),
	'run_attempt': os.environ.get('GITHUB_RUN_ATTEMPT', 'local'),
	'sha256': digest, 'files': files,
}
(root / 'release.json').write_text(json.dumps(metadata, indent=2) + '\n')
os.environ.update({
	'EXPECTED_SHA': sha, 'EXPECTED_VERSION': package['version'], 'EXPECTED_SHA256': digest,
	'EXPECTED_RUN_ID': metadata['run_id'], 'EXPECTED_RUN_ATTEMPT': metadata['run_attempt'],
})
verifier['verify']()
if os.environ.get('GITHUB_OUTPUT'):
	with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
		for key in ['version', 'sha256']:
			output.write(key + '=' + metadata[key] + '\n')
if os.environ.get('GITHUB_STEP_SUMMARY'):
	with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
		summary.write('\nValidated tarball SHA-256: `' + digest + '`\n')
