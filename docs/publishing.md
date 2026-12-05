# Publishing to npm

Releases continue to use the existing package version, changelog, release notes,
Git tags and GitHub release process. This workflow does not bump versions, create
Git tags or create GitHub releases. Merge the intended version and release changes
through the normal review process before dispatching a release.

## One-time npm configuration

An npm package maintainer must open the settings for `homebridge-cync-app` on
npmjs.com and add a **GitHub Actions** Trusted Publisher with these exact values:

| Field | Value |
| --- | --- |
| Organization or user | `dash16` (GitHub user) |
| Repository | `homebridge-cync-app` |
| Workflow filename | `publish.yml` |
| Environment | Leave blank (the workflow does not use an environment) |
| Allowed actions | Enable direct publishing with `npm publish` |

The workflow path is `.github/workflows/publish.yml`. Do not enter that full path
in npm's workflow filename field. Dist-tag management permission is unnecessary:
`npm publish --tag` assigns the tag during publication. No repository publishing
secret or persistent npm credential is needed.

Use a public repository and public package for automatic npm provenance. The
workflow uses GitHub-hosted Ubuntu runners, Node.js 24 and checks npm >= 11.5.1.
Dependency caching is explicitly disabled. See the
[npm Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/).
New publisher configurations currently expire unless the first successful publish
occurs within two days; create or recreate the configuration near acceptance testing.

## Validation-only runs

After merging this workflow, open **Actions → Publish to npm → Run workflow**.
Select the default branch (`main`) and leave **Publish to npm** unchecked. This is
the default. Runs from other branches or forks skip both jobs.

Validation checks package identity, repository metadata, supported version syntax
and that the version is absent from the public npm registry. Registry errors fail
closed. It runs `npm ci`, lint, build, the full `npm test` suite, an npm publish dry
run (including the existing `prepublishOnly` lifecycle), and `npm pack --dry-run
--json` inspection. It checks required runtime/UI files and rejects credential-like
files. Inspect the complete pack listing in the logs for unintended files as well.
No validation step writes to the registry. An already published candidate fails
validation intentionally; prepare the next intended release version first.

The job summary reports package name, version, selected tag and the exact source
commit. Validation-only jobs do not receive OIDC write permission.

## Beta and stable releases

1. Follow the existing versioning and release process. Use `x.y.z-beta.N` for a
   beta (tag `beta`) or `x.y.z` for stable (tag `latest`). Other prereleases and
   build metadata are rejected. Keep package-lock.json consistent with package.json.
2. Merge and review the release commit on the default branch. Check that npm's
   Trusted Publisher configuration is ready.
3. Run validation only and review its summary, tests and package listing.
4. Dispatch again from the default branch with **Publish to npm** checked.
   Confirm the source commit in the summary is the intended release commit.
5. The publishing job repeats all validation on a fresh runner at the same dispatch
   SHA, then runs `npm publish --tag` with the derived tag and explicit public registry.
   Existing lifecycle scripts remain active. npm automatically generates provenance
   through OIDC; the workflow does not disable it.

All dispatches share a concurrency group; active runs are not cancelled. GitHub
may replace an older pending run with a newer pending dispatch. A duplicate version
is rejected, including during the final availability check. npm also rejects any
race to publish an existing version. Each successful release moves only its selected
`beta` or `latest` tag as part of publication; there is no separate tag mutation step.

## Verify publication and provenance

For the version shown in the job summary, run read-only checks:

```sh
npm view homebridge-cync-app@VERSION version dist.integrity dist.attestations --json
npm view homebridge-cync-app dist-tags --json
```

Confirm the intended tag resolves to the exact version. On the npm version page,
open the provenance details and confirm the repository, workflow and source commit
match the Actions summary. Check the linked Actions run succeeded. For an installed
copy in a temporary consumer project, `npm audit signatures` verifies registry
signatures and available provenance attestations.

## Interactive local fallback

Use a clean checkout of the intended release commit with Node.js 24 and a current
npm CLI. Run `npm ci`, `npm run lint`, `npm run build`, `npm test`, then the three
checks below. The metadata step prints the correct tag; the pack check exercises
the existing lifecycle without publishing:

```sh
node .github/scripts/validate-release.mjs metadata
node .github/scripts/validate-release.mjs available
node .github/scripts/validate-release.mjs pack
```

Authenticate interactively with `npm login --auth-type=web`, using your own npm
account and required 2FA, then run `npm publish --tag beta` or `npm publish --tag
latest` as appropriate, with `--registry=https://registry.npmjs.org`. Do not create
or copy an access token into the workflow. Local publication does not receive the
GitHub Actions OIDC provenance automatically. Verify the result as above.

## Acceptance before retiring the old granular token

No npm publication is part of implementing this workflow. Before retiring the old
granular access token, maintainers must complete these acceptance checks:

- Merge this PR, configure the exact npm Trusted Publisher, and run default-mode
  validation successfully for an unpublished intended release.
- Confirm a non-default-branch dispatch skips publication and validation-only runs
  have no OIDC permission or registry writes. Confirm unsupported prereleases,
  duplicate versions and failed tests stop the workflow.
- Explicitly authorize and perform a real beta release through OIDC with no npm
  publishing secrets supplied; verify its tag, contents, installability and
  provenance source SHA. A dry run cannot prove npm's OIDC trust is configured.
- At the next intended stable release, verify `latest` routing and provenance too.
  Never invent a release or move existing tags merely to test this workflow.
- Verify interactive local login/2FA fallback remains available. Then revoke the
  old granular token in npm and remove obsolete publishing secrets from GitHub.
  Consider npm's “Require two-factor authentication and disallow tokens” package
  setting after successful acceptance. No token creation or inspection is needed.

Only the publishing job has `id-token: write`; GitHub contents access is read-only,
checkout credentials are not persisted, and validation-only runs cannot obtain
publishing credentials. Dependencies and lifecycle scripts in the publishing job
execute with OIDC available: protect default-branch changes and review release
scripts/dependencies as part of the publishing trust boundary. Existing `ci.yml`
continues to run unchanged.
