# Publishing to npm

Releases keep the existing versioning, changelog, Git tag and GitHub release
process. The publishing workflow does not bump versions or create Git releases.
Merge the intended release changes through normal review first.

## Required manual configuration

A repository administrator must create a GitHub environment named **npm-publish**
in `dash16/homebridge-cync-app` under Settings → Environments. Set deployment
branches and tags to **Selected branches and tags**, with a **branch** rule for
`main` only, and no tag rules. Do not use “Protected branches only” as a substitute
for the explicit `main` rule. Required reviewers are optional: do not require a
separate reviewer or disable self-approval in a way that blocks the sole maintainer.
The environment is a branch restriction, not a mandatory second-person approval.
Configure it before the first real release; YAML alone cannot enforce these settings.

An npm package maintainer must configure the `homebridge-cync-app` package's
Trusted Publisher on npmjs.com for **GitHub Actions**:

| Field | Required value |
| --- | --- |
| Organization or user | `dash16` (GitHub user) |
| Repository | `homebridge-cync-app` |
| Workflow filename | `publish.yml` |
| Environment name | `npm-publish` |
| Allowed actions | Enable direct `npm publish` |

Enter only the filename, not `.github/workflows/publish.yml`. The environment name
must match exactly. If the previous environment-less configuration exists, replace
it with the matching configuration; npm does not allow editing its identity fields.
Dist-tag management permission is unnecessary for `npm publish --tag`. No persistent
npm credential or publishing secret is required. Keep both repository and package
public for automatic provenance. Newly created publisher configurations currently
need a successful first publication within two days; create or recreate near testing.
See [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/).

No GitHub environment, npm publisher, package settings, tokens or registry tags are
configured by this implementation. These are manual acceptance requirements.

## Validation only (the default)

Open **Actions → Publish to npm → Run workflow**, select `main`, and leave
**Publish to npm** unchecked. Expected version/SHA may remain empty in this mode.
The validation job has only `contents: read`; the publishing job is skipped and
no OIDC publishing credentials are available. Branches other than `main`, forks,
and a repository whose default branch is no longer `main` skip both jobs.

Validation checks package/repository identity, accepts only stable `x.y.z` or
`x.y.z-beta.N`, and rejects already-published versions and registry errors. It runs
`npm ci`, lint, build and the full `npm test` suite. It then explicitly runs the
existing `npm run prepublishOnly` (npm pack does not run that hook) and creates an
actual tarball with `npm pack`. Normal pack/prepare lifecycle hooks remain active
in this unprivileged job. Package scripts are unchanged.

Validation reads the actual tar archive without extracting or executing it. It
checks package.json against the source metadata, required runtime/UI files, unsafe
paths, links, duplicate entries, credential-like filenames and size limits. It
records the actual file list, sizes and per-file SHA-256 hashes, plus the tarball's
SHA-256, package identity, selected tag, source commit and workflow run/attempt.
Inspect the complete listing for unintended files as well: filename guards are not
a general secret scanner.

The tarball (`package.tgz`) and metadata (`release.json`) are uploaded as an
immutable v4 Actions artifact named `npm-release-RUN_ID-RUN_ATTEMPT`, retained for
seven days. Each upload gets a new ID; overwrite is disabled and missing files fail.
The job summary records name, version, tag, source SHA and tarball SHA-256. Registry
checks are read-only. An already-published current version intentionally fails;
a successful full run needs the next intended unpublished release.

## Explicit beta or stable publication

1. Follow the normal release/version process and merge an unpublished version to
   `main`. Use `x.y.z-beta.N` for `beta`, or `x.y.z` for `latest`. Other prereleases,
   build metadata and publishing overrides are rejected. Keep the lockfile consistent.
2. Record the intended full 40-character commit SHA and exact package version.
   Run validation only and inspect tests, summary, file listing and checksum.
3. Dispatch **Publish to npm** from `main`, check the publish input, and supply
   **expected_version** and **expected_sha** with those exact values. These fields
   are optional in the form only to support validation-only runs. Publication
   requires both, and missing/mismatched values fail in the unprivileged job before
   the privileged job is eligible to start. If main advanced since review, dispatch
   fails rather than silently authorizing the newer commit. Review the new commit
   and submit its values only if you intend to release it.
4. The validation job builds and tests the dispatch SHA, creates and verifies a new
   tarball, and uploads it. The `npm-publish` environment then gates the publishing job.
5. The fresh privileged runner has no checkout, application dependencies, builds,
   tests or application lifecycle execution. It installs only the fixed npm CLI
   tooling (with scripts disabled), downloads the exact artifact ID returned by
   this run's validation job, and verifies its checksum against an independent job
   output. It rechecks expected version/SHA, run/attempt, identity, file manifest and
   archive safety. Missing/extra files, corrupt bytes or substituted metadata fail.
6. Immediately before publication, a fresh fail-closed registry check rejects
   duplicate versions. The runner publishes the same tarball bytes with
   `npm publish "$RELEASE_DIR/package.tgz" --tag "$RELEASE_TAG" --ignore-scripts
   --registry=https://registry.npmjs.org`. No pack, prepare, prepublishOnly, publish
   or postpublish hook executes in this job. Publication does not recreate the package.

All dispatches share the `npm-publishing` concurrency group. Active runs are not
cancelled, though GitHub may replace an older pending run with a newer dispatch.
Each job has a 20-minute timeout. A successful release updates only its selected
`beta` or `latest` tag through publication; there is no separate tag mutation step.
The registry is the final defense against a concurrent duplicate publication.

Prefer a fresh dispatch over rerunning an old workflow when releasing: artifact
metadata is bound to both run ID and run attempt, so rerunning only the publishing
job against a previous attempt's artifact fails intentionally.

## Tarball publishing and provenance compatibility

Both jobs use Node.js 24 and explicitly select **npm 11.19.0**. All Actions used by
this workflow are pinned to full upstream commit SHAs with version comments;
existing `ci.yml` remains unchanged. Dependency caching is disabled in both jobs.

The selected npm CLI supports local tarball package specs and `--ignore-scripts`:
see [npm publish documentation](https://docs.npmjs.com/cli/v11/commands/npm-publish/).
Source review of [npm 11.19.0 publish](https://github.com/npm/cli/blob/v11.19.0/lib/commands/publish.js)
confirms that the tarball bytes go through the same OIDC exchange and libnpmpublish
path as directory publication; lifecycle execution is limited to directory specs
and additionally disabled here. Its [OIDC helper](https://github.com/npm/cli/blob/v11.19.0/lib/utils/oidc.js)
automatically enables provenance for public GitHub repositories and public packages.
The bundled libnpmpublish generates the attestation over the tarball digest, using
GitHub environment variables for repository, workflow, run and source SHA; a checkout
is not needed. No provenance-disabling option is set. This source verification and
local tarball checks do not replace a real OIDC/provenance acceptance release.

The publisher trusts the pinned Actions, selected npm CLI and GitHub-hosted runner.
The unprivileged build still trusts the reviewed release source and dependencies;
artifact checks establish which validated bytes are published, not that those bytes
are free from malicious application behavior. Protect workflow and default-branch
changes. Only the publishing job has `id-token: write`, and it runs inline
standard-library verification code without executing anything from the downloaded
archive. npm configuration files are disabled in that job to avoid auth/provenance
or registry overrides. No credentials are persisted by checkout.

## Verify publication and provenance

Use read-only checks for the version in the job summary:

```sh
npm view homebridge-cync-app@VERSION version dist.integrity dist.attestations --json
npm view homebridge-cync-app dist-tags --json
```

Confirm the intended tag resolves to the exact version. Open the npm version's
provenance details and confirm the source SHA, repository, workflow and linked
Actions run. Download the published tarball in a temporary directory with
`npm pack homebridge-cync-app@VERSION --ignore-scripts` and compare its SHA-256
(`shasum -a 256 FILE.tgz`) to the workflow summary and retained artifact. This checks
that the registry serves the validated bytes. Install in a temporary consumer and
run `npm audit signatures` to verify signatures and available attestations.

## Interactive local fallback

Use a clean checkout of the intended release commit, Node.js 24 and npm 11.19.0.
Run `npm ci`, `npm run lint`, `npm run build`, `npm test`, then:

```sh
node .github/scripts/validate-release.mjs metadata
node .github/scripts/validate-release.mjs available
export RELEASE_DIR="$(mktemp -d)"
echo "$RELEASE_DIR"
node .github/scripts/validate-release.mjs pack
```

Retain the printed temporary directory path. Inspect its metadata and tarball listing. Authenticate interactively
with `npm login --auth-type=web` and required 2FA. Publish that exact tarball with
`npm publish /absolute/path/package.tgz --tag beta --ignore-scripts
--registry=https://registry.npmjs.org`, or use `--tag latest` for stable. The existing
prepublishOnly semantics have already run during preparation. Do not create or copy
access tokens into Actions. Local publication does not get GitHub OIDC provenance
automatically; verify the registry and tarball as above.

## Acceptance before retiring the old granular token

Implementation must not publish or move existing npm tags. After merge, maintainers
must complete these checks at intended release opportunities:

- Configure the `npm-publish` environment with only a `main` branch deployment rule
  and a matching npm Trusted Publisher permitting direct npm publish. Confirm the
  sole maintainer can publish without a separate required reviewer.
- Run default-mode validation for an intended unpublished release. Verify only the
  unprivileged job ran, with no OIDC permission or registry writes; inspect the
  retained actual tarball, metadata and summary checksum.
- Confirm non-main dispatches skip both jobs, and missing/wrong expected version or
  SHA fails before the privileged job starts. Test a main-advance mismatch. Confirm
  unsupported prereleases, duplicate versions and failed tests block publication.
- Review automated tampering tests: absent/extra artifact files, checksum corruption,
  identity/metadata/file-list mismatches, unsafe paths, links and missing runtime
  assets all fail closed. Confirm the same-run artifact ID appears in the job logs.
- Explicitly authorize a real intended beta OIDC release with no npm secrets.
  Verify the selected version/tag, installability, registry tarball SHA-256 and
  automatic provenance SHA/workflow/run. Confirm privileged logs show no checkout,
  npm ci, build, test or lifecycle execution. Tooling-only npm installation is expected.
- At the next intended stable release, verify `latest`, exact bytes and provenance.
  Never invent a release or move tags merely to test routing. Dry runs cannot prove
  npm trust, environment restrictions or provenance issuance work end to end.
- Verify interactive login/2FA fallback remains usable. Only after acceptance revoke
  the old granular token and remove obsolete GitHub publishing secrets. Consider
  npm's “Require two-factor authentication and disallow tokens” setting afterward.
  Do not create or inspect tokens as part of this implementation.

## Unmerged PR 50 beta.7 acceptance release

**Current verified limitation:** both validate and publish jobs in the existing `publish.yml` require `github.ref == refs/heads/main`. Checkout uses the dispatch ref. The metadata gate requires `expected_sha == GITHUB_SHA`; the privileged job repeats this equality and verifies the same SHA in artifact metadata. `npm-publish` is documented as main-only. Therefore dispatching the workflow on the PR branch skips both jobs, while dispatching on main with a PR SHA fails the equality gate. Supplying beta.7 inputs does not select PR source. Keeping PR #50 draft and publishing its revision is **not supported by the workflow as it currently exists**. The package version bump does not change that.

The workflow and release scripts are intentionally unchanged in this metadata/documentation revision. No Actions dispatch, environment-rule change, registry write or publication has occurred. Existing environment/Trusted Publisher settings have not been independently revalidated here. No credential files are needed or inspected.

A separate reviewed release-path change is required before a no-merge OIDC acceptance release can be confirmed as executable. The proposed path should keep `publish.yml` dispatch and the privileged job on main, with the existing `npm-publish` environment and Trusted Publisher identity. It should introduce an explicitly selected, immutable candidate SHA for beta-only acceptance releases, pin that SHA to the reviewed head of same-repository draft PR #50, and bind validation, checkout, tarball metadata, privileged verification and the publication summary to that **candidate SHA**, separately from the workflow dispatch SHA. Current equality gates must be changed deliberately; they cannot simply be bypassed. Provenance must clearly distinguish workflow source from package source and be validated for the selected npm CLI. The privileged job must still run without candidate checkout/dependencies/lifecycle execution, verify exact immutable artifact ID and digest, and retain all existing duplicate-version and archive-safety checks. Stable/latest releases must retain their main-only behavior. Review and test this path separately before allowing publication.

Once that separate path is approved and deployed to main (without merging PR #50):

1. Record PR #50's full reviewed candidate commit SHA and exact version `0.7.6-beta.7`; confirm CI is passing for that SHA and the version is unpublished. Keep the PR draft.
2. Dispatch the revised workflow from main in validation-only mode, explicitly selecting that candidate SHA. Inspect full tests, artifact manifest, version, beta tag, candidate/workflow SHAs and tarball SHA-256. Confirm the packed version and compiled runtime files match the candidate.
3. With explicit publication authorization, dispatch the same reviewed candidate/version through that revised workflow with publishing enabled. A fresh validation job must produce the artifact for the same run; the privileged job publishes those exact bytes via existing OIDC trust, with `--tag beta --ignore-scripts`. Never submit a PR SHA to today's `expected_sha` input and expect it to select source.
4. Verify npm version, beta tag, integrity, registry tarball checksum and provenance against that run and candidate. Install the exact version only on approved acceptance instances, complete E/F, then review PR #50 for readiness. Do not move latest, merge, or mark acceptance complete merely because beta publication succeeds.

This is a proposed procedure contingent on the separate workflow enhancement, not a claim that the existing workflow already supports it. If publishing workflow changes are not approved, leave beta.7 prepared but unpublished and keep PR #50 draft; merging prematurely is not a release workaround.


## Final PR50 acceptance closeout

E/F acceptance is now complete as recorded in [the acceptance closeout](issue-46-production-acceptance.md), with the explicit Phase F retention exception. The unmerged beta procedure above is historical preparation guidance, not a remaining requirement or authorization to change the workflow. No workflow enhancement is required for ordinary publication after an explicitly approved merge to main. Preserve both main-only job guards, exact dispatch SHA/version selection, immutable artifact verification and OIDC Trusted Publishing. Beta.7 remains prepared and unpublished by this closeout; merge, publication and deployment each require operator approval.
