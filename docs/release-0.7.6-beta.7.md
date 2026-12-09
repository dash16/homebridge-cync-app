# 0.7.6-beta.7 — Xlink session extrusion mitigation

This acceptance beta prepares PR #50's mitigation for [Issue #46](https://github.com/dash16/homebridge-cync-app/issues/46) for multi-instance testing. PR #50 remains draft until acceptance is complete. Version preparation does not mean the package has been published or that #46 is resolved. Stable remains 0.7.5.

## Changes from beta.6

- Encode SDK-compatible Xlink login with an independent, persistent, cryptographically random 16-hex resource for each platform scope. Keep this resource separate from REST authentication material.
- Require a status-zero login response within 15 seconds before Xlink commands, mesh requests or heartbeat. Clean up stale connection/authentication work on shutdown and account changes.
- Recognize explicit type-14 reason-3 extrusion, allow one retry after a 60-second cooldown, then suspend on repeated extrusion. Do not rotate resources or initiate REST reauthentication to resolve contention. Login status 3 remains a separate rejection.
- Preserve REST discovery and accessory registration when Xlink is unavailable or rejected. Device control and live state still require authenticated Xlink. Restore valid account-bound authorize-only tokens without a legacy login blob; retain strictly account-validated legacy-cache recovery.
- Reuse deterministic platform scopes across reconstruction and ordering changes. Competing duplicate identifiers reject transport initialization; detected earlier duplicate occurrence slots require review without silently changing saved identities.

This release-preparation revision changes version metadata and documentation only. It retains existing account-switch isolation, credentials and accessory topology, the 180-second heartbeat, controller/mesh behavior and TLS fallback policy. The expired server certificate remains a separate transport-security concern; status-10 diagnostic probes and unmatched responses do not establish controller reachability.

## Acceptance status

**Physical acceptance through D4 is complete as reported by the maintainer**, including resource identity persistence and lease lifecycle validation. This record does not add unprovided trial timestamps, operation counts or new independent log verification.

- **Phase E — multi-instance coexistence: pending.** Test independently operating Homebridge installations with distinct resources on the same approved account, both connection orders and official-app activity.
- **Phase F — extended soak and credential renewal: pending.** Observe sustained control/state synchronization and actual scheduled credential renewal with identity stability and no extrusion/reconnect contention.

See the [acceptance record and procedure](issue-46-production-acceptance.md), [identity design](issue-46-mitigation-design.md) and [diagnostic evidence](issue-46-p8-closeout.md). Diagnostic concurrency and official-app physical operations do not substitute for these production phases.

## Upgrade and install after publication

Back up the approved acceptance installation privately, preserve its platform name/child-bridge username and storage, then select the exact beta in Homebridge UI or run:

```sh
npm install -g homebridge-cync-app@0.7.6-beta.7
```

Restart Homebridge/its child bridge and verify accessory retention, account-bound credential restoration and resource persistence. Valid beta.6 bound sessions need no new sign-in for this mitigation. Earlier unbound sessions still require the existing one-time account-verification migration. Unique names/child usernames are required for independent platforms sharing storage. Cloned storage can duplicate resources across hosts; resolve clone identity offline before simultaneous operation. Renaming an instance or changing its child username requires explicit identity migration to preserve the resource.

## Validation and publication

Local lint and TypeScript build/strict checks passed. The complete suite passed **119/119 on Node 22.23.2 and 119/119 on Node 24.21.0**, including release artifact tampering regressions. Actual release tarball validation uses the existing pack/prepare/verifier path; its result and candidate commit are recorded in PR #50’s release-preparation report. No live authentication or production deployment is performed during release preparation.

The existing Trusted Publishing workflow is main-only and cannot directly publish this unmerged PR revision. See [the beta.7 publishing restriction and required procedure](publishing.md#unmerged-pr-50-beta7-acceptance-release). Do not merge PR #50 to bypass acceptance, dispatch a misleading main release, use an npm token, or claim a beta was published from this preparation alone.
