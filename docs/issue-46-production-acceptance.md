# Issue 46 — actual Homebridge acceptance

## Final disposition — December 16, 2026

Operator-reported physical validation is complete. This closeout records the supplied evidence; no new live test or independent replay was performed.

| Acceptance phase | Final disposition |
| --- | --- |
| A–D, through D4 | PASS, maintainer-reported; includes identity persistence and lease lifecycle |
| E — multi-instance coexistence | PASS |
| F — extended soak and credential renewal | PASS with documented evidence-retention exception |

### Phase E — PASS

Production (DS218plus) and development (Grapefruit) ran independent PR50 instances against the same Cync account alongside the official app, with independent persistent Xlink resources. Production used a verified local PR50 npm tarball packaged as `0.7.6-beta.6`; migration of legacy credentials without a verified account email required the expected one-time account verification.

E4 passed 17/18 initial physical operations; the unsuccessful development RGB command succeeded on retry. E5 used separate devices for the production and development HomeKit homes and passed 10/10 operations, including physical response and cross-client synchronization. The E4 failure was not reproduced. Home.app caching while switching homes remains a hypothesis, not an established cause. E6 retained logs established approximately 31 minutes of simultaneous operation, 10/10 successful heartbeats per instance, and no observed extrusion or unexpected reconnections in that window.

### Phase F — PASS with evidence-retention exception

Extended real-world observation ran December 8–16, 2026. Final physical validation confirmed the reference Light Strip responded through production HomeKit, development HomeKit and the official Cync app, with changes reflected across all three.

| Instance | Successful unattended renewal (PST) | Next scheduled renewal (PST) |
| --- | --- | --- |
| Development | Dec 14, 9:46 AM | Dec 20, 8:34 AM |
| Production | Dec 14, 8:20 PM | Dec 20, 7:08 PM |

Persisted authentication history confirmed scheduled execution without intervention, successful access/refresh token rotation, replacement credential persistence and next-renewal scheduling, with no recorded refresh rejection during observation. Renewed development credentials restored after subsequent restarts. Physical control and cross-client state synchronization passed after both renewals.

Production history identifies the same process for December 8 authentication and December 14 renewal. Development history records a continuous run from approximately December 10, 12:46 PM through December 16, 2:07 AM, encompassing renewal. Development also experienced restarts; the entire eight-day observation is not uninterrupted process uptime.

Homebridge log rotation and plugin debug volume prevented retention of complete extended-soak transport history. Independent capture should have been established beforehand. Continuous Xlink connectivity, complete heartbeat counts and absence of extrusion across the full observation cannot be conclusively established. REST renewal does not establish uninterrupted Xlink connectivity. Authentication history independently establishes successful unattended renewal on both installations.

Accept Phase F with this explicit exception: controlled coexistence, retained transport evidence, extended real-world operation and final physical validation collectively support acceptance. Do not repeat the soak solely to recover missing historical logs. Follow-up: [diagnostic logging and evidence retention #51](https://github.com/dash16/homebridge-cync-app/issues/51), related to existing logging requests #35 and #5.

### Deferred findings

These remain outside PR50; no evidence establishes PR50 causation:

- Reported defect: show accessory remains ON after static color overrides an active show.
- Intermittent observed physical control of 3-in-1 plug and Far Downlight despite cloud acknowledgments; root cause unconfirmed. Related control/sync investigations: #41, #42 and #36; no duplicate issue opened.
- HomeKit availability for disconnected devices remains a separate reporting concern, related to #41.
- Existing expired cloud TLS certificate and relaxed fallback remain a separate security concern.
- Production identity-file executable bits and Synology ACL behavior are environmental observations requiring separate investigation.
- Home.app responsiveness when switching homes is an unverified hypothesis.
- Production child-bridge Node runtime versus supported engine range remains unreconciled; physical success does not establish runtime support.

The procedures below are retained as reference, not requests to repeat completed testing. Merge and publication require explicit operator approval. See [release notes](release-0.7.6-beta.7.md).

## Upgrade and identity

1. On a dedicated approved installation, record current beta version, Node/Homebridge versions, platform/child bridge names, accessory counts and categories. Privately back up Homebridge storage, config and credentials. Do not publish their contents. Stop that instance before upgrading; install the candidate without resetting accessories, clearing token storage or changing account/config names. Beta.7 is prepared for the remaining acceptance; install only after confirmed publication of the reviewed revision.
2. Confirm already bound valid credentials restore without new REST sign-in, accessory UUIDs/counts/topology remain stable and existing HomeKit pairings survive. The earlier account-binding migration still applies to unbound legacy credentials; this mitigation does not waive that security check. Confirm login acceptance precedes mesh initialization and command traffic. With Xlink unavailable or rejected, verify REST-discovered accessories still register without cloud retry churn; commands/state requests must remain gated. Test a bound stored authorize-only token with no lanLoginCode and confirm startup needs no legacy cache or new REST authentication.
3. Check sidecar permissions are private (0600 identity and lease; 0700 newly created directory). Compare resource identity privately before/after restart and ordinary token refresh; record equality only, never the value. Restart the child bridge twice, verifying the same identity and no stale transport or lease contention. Upgrade again with unchanged scope and repeat.
4. Confirm independent named platforms/child bridges and independent storage roots get distinct resources, comparing privately. Unique platform names or child-bridge usernames are required in each storage root. Reconstruction/reordering must preserve resources; duplicate identifiers must reject the competing transport. Prior occurrence-based duplicate slots require offline ownership review and explicit migration; do not delete identities to bypass this check. Renaming a platform or changing a child username requires an explicit identity migration. A copied backup retains its resource; never run a clone concurrently until its stopped, uniquely identified slot has been assigned a fresh identity by removing only that clone's identity sidecar offline. Keep the original sidecar. Do not clear credentials or remove a live lease/lock. PID reuse or interrupted lock requires confirming no writer remains before manual cleanup.

## App coexistence and physical function

5. Hold account, controller, network, app version and device set constant. Test Homebridge first → official app, then official app first → Homebridge. Observe both orders for at least 20 minutes after the second participant connects. Include startup, midpoint and final operations after the threshold. Record wall-clock boundaries and counting windows. Do not infer app socket continuity from a responsive UI alone.
6. In each order operate physical lights (on/off, brightness, color/temperature where supported), plugs (including each relay on a multi-outlet device), switches and show accessories through HomeKit. Operate them through the official app and locally where applicable. Physically verify each change. Confirm HomeKit reflects app/local changes and app reflects HomeKit changes. Record category-specific pass/fail, state convergence latency, missing/duplicate accessories and stale state; an acknowledged command or heartbeat alone is not physical success.
7. Repeat a child bridge restart with the app active and the reverse app restart with Homebridge active. Confirm same resource, authenticated readiness, resynchronization and physical/bidirectional function. Inspect for non-response type 14 reason 3, unexpected closes and repeated reconnect contention. Login status 3 must be recorded separately as rejection.

## Recovery and Phase E reference — multi-instance coexistence

8. Interrupt only the approved installation's network, restore it and verify existing exponential network recovery, status-zero login gating, stable resource, mesh-state resynchronization and physical control. Restart during an outstanding connection/login to verify old sockets/timers do not continue. Do not deliberately trigger new REST authentication or invalidate production credentials.
9. Run two separately installed Homebridge instances with the same approved account, distinct storage/resources and isolated HomeKit bridges; test both connection orders with official app activity. Ensure accessory duplication is understood as separate bridges, not a topology change in one bridge. Check at least 20 minutes per order, with no extrusion/reconnect contention and privately confirmed distinct stable resources. Account switching must retain existing isolation: no old-account devices, cache or socket callbacks may appear in the new account.
10. Use local synthetic tests for rejection/timeout/extrusion behavior. Do not deliberately collide live identities without separate approval. Expected reason-3 behavior is one recovery after 60 seconds, then suspension on a second extrusion for the account session, with no identity rotation or REST reauthentication. Ordinary network retries remain separate. A suspended platform requires review/restart; do not loop restarts to defeat the cap.

## Phase F reference — extended soak and credential renewal

After Phase E, run a longer unattended soak (target at least 24 hours and long enough to observe scheduled credential renewal) on the approved acceptance installations. Confirm successful refresh saves and restores the renewed credentials, Xlink identity remains unchanged, control/state synchronization continues, and no extrusion or reconnect contention develops. Record actual elapsed time and renewal observations separately; a 24-hour run without a renewal does not complete renewal acceptance. Do not force new REST sign-in, invalidate credentials or claim renewal from synthetic tests. Preserve diagnostics privately and report only redacted summaries.

## Decision and rollback

Accept only after physical control and bidirectional state pass for supported categories in both app orders, restart/network recovery and independent instances pass, accessory/credential preservation is confirmed and sustained observation has no unexplained extrusion or reconnect loop. Track liveness, device reachability and physical results separately. Status-10 probes are not proof of reachability. Log the exact candidate commit/version, durations, deviations and unresolved failures without identifiers or packet dumps. Stop on unexpected authentication churn or cross-account data. Roll back to the prior package with preserved storage; retain new identity files for later review, and do not copy them into another running instance. Keep the separate expired-certificate/TLS concern open.
