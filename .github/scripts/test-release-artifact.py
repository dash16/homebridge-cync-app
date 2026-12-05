"""Exercise the exact verifier embedded in the credentialed job with hostile artifacts."""
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest
from unittest.mock import patch

module = runpy.run_path('.github/scripts/verify-artifact.py')


class ArtifactTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory()
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.package = json.loads(Path('package.json').read_text())
		self.entries = {name: b'content' for name in [
			'dist/index.js', 'config.schema.json', 'homebridge-ui/server.js',
			'homebridge-ui/public/index.html', 'README.md', 'LICENSE',
		]}
		self.entries['package.json'] = json.dumps(self.package).encode()
		self.write_tar()
		self.env = {
			'RELEASE_DIR': str(self.root), 'EXPECTED_SHA': 'a' * 40,
			'EXPECTED_VERSION': self.package['version'], 'EXPECTED_RUN_ID': '123',
			'EXPECTED_RUN_ATTEMPT': '1', 'GITHUB_OUTPUT': '',
		}
		self.record()

	def write_tar(self, special=None):
		with tarfile.open(self.root / 'package.tgz', 'w:gz') as archive:
			for path, data in self.entries.items():
				entry = tarfile.TarInfo('package/' + path)
				entry.size = len(data)
				archive.addfile(entry, io.BytesIO(data))
			if special:
				archive.addfile(special, io.BytesIO(b''))

	def record(self):
		_, files = module['inspect_tar'](self.root / 'package.tgz')
		digest = hashlib.sha256((self.root / 'package.tgz').read_bytes()).hexdigest()
		self.env['EXPECTED_SHA256'] = digest
		self.metadata = {
			'name': self.package['name'], 'version': self.package['version'],
			'tag': 'beta' if '-beta.' in self.package['version'] else 'latest',
			'sha': 'a' * 40, 'run_id': '123', 'run_attempt': '1', 'sha256': digest, 'files': files,
		}
		self.write_metadata()

	def write_metadata(self):
		(self.root / 'release.json').write_text(json.dumps(self.metadata))

	def verify(self):
		with patch.dict(os.environ, self.env), patch('sys.stdout', io.StringIO()):
			module['verify']()

	def test_valid_exact_artifact(self):
		self.verify()

	def test_missing_or_extra_artifacts(self):
		(self.root / 'extra').touch()
		with self.assertRaises(ValueError):
			self.verify()
		(self.root / 'extra').unlink()
		(self.root / 'package.tgz').unlink()
		with self.assertRaises(ValueError):
			self.verify()

	def test_corrupt_bytes(self):
		with (self.root / 'package.tgz').open('ab') as archive:
			archive.write(b'changed')
		with self.assertRaisesRegex(ValueError, 'checksum'):
			self.verify()

	def test_metadata_and_contents_mismatches(self):
		original = copy.deepcopy(self.metadata)
		for key in ['name', 'version', 'tag', 'sha', 'run_id', 'run_attempt', 'sha256', 'files']:
			with self.subTest(key=key):
				self.metadata = copy.deepcopy(original)
				self.metadata[key] = [] if key == 'files' else 'wrong'
				self.write_metadata()
				with self.assertRaises(ValueError):
					self.verify()

	def test_changed_package_identity_with_recomputed_checksum(self):
		self.package['name'] = 'other-package'
		self.entries['package.json'] = json.dumps(self.package).encode()
		self.write_tar()
		self.env['EXPECTED_SHA256'] = hashlib.sha256((self.root / 'package.tgz').read_bytes()).hexdigest()
		self.metadata['sha256'] = self.env['EXPECTED_SHA256']
		self.write_metadata()
		with self.assertRaisesRegex(ValueError, 'identity'):
			self.verify()

	def test_unsafe_or_missing_tar_contents(self):
		for name in ['package/../escape', '/absolute', 'package/.npmrc', 'package/.env', 'package/private.key']:
			with self.subTest(name=name):
				self.write_tar(tarfile.TarInfo(name))
				with self.assertRaises(ValueError):
					module['inspect_tar'](self.root / 'package.tgz')
		for kind in [tarfile.SYMTYPE, tarfile.LNKTYPE]:
			entry = tarfile.TarInfo('package/link')
			entry.type = kind
			entry.linkname = '/outside'
			self.write_tar(entry)
			with self.assertRaises(ValueError):
				module['inspect_tar'](self.root / 'package.tgz')
		self.write_tar(tarfile.TarInfo('package/package.json'))
		with self.assertRaises((ValueError, json.JSONDecodeError)):
			module['inspect_tar'](self.root / 'package.tgz')
		del self.entries['dist/index.js']
		self.write_tar()
		with self.assertRaisesRegex(ValueError, 'Missing required'):
			module['inspect_tar'](self.root / 'package.tgz')

	def test_inline_privileged_verifier_is_the_tested_source(self):
		workflow = Path('.github/workflows/publish.yml').read_text()
		start = workflow.index("          python3 - <<'PY'\n") + len("          python3 - <<'PY'\n")
		end = workflow.index('          PY\n', start)
		inline = ''.join(line[10:] + '\n' for line in workflow[start:end].splitlines())
		self.assertEqual(inline, Path('.github/scripts/verify-artifact.py').read_text().expandtabs(4))
		# Execute the inline code too, using the valid fixture, without GitHub/npm access.
		with patch.dict(os.environ, self.env), patch('sys.stdout', io.StringIO()):
			exec(compile(inline, '<publish workflow verifier>', 'exec'), {'__name__': '__main__'})


if __name__ == '__main__':
	unittest.main()
