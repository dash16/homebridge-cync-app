# Issue 46 — P8 investigation closeout

**Later production acceptance update:** beta.7 preparation records maintainer-reported completion through D4, including resource identity persistence and lease lifecycle validation. Phase E multi-instance coexistence and Phase F extended soak/credential renewal remain pending. See the [current acceptance record](issue-46-production-acceptance.md); the P8 evidence below remains a historical diagnostic closeout.

The live diagnostic investigation is complete under the maintainer-approved revised criteria. SDK-compatible login with distinct Xlink resources is an experimentally supported mitigation candidate. Actual Homebridge production physical acceptance remains pending. No additional live authentication, subscription or device operations were performed during this closeout.

## Evidence and limits

Review used the nine explicitly authorized sanitized JSONL files below, existing harness implementation and recovered APK findings. Credential files, OTPs, account/device identifiers and raw protocol payloads were excluded. Aggregation used allowlisted event classifications, aliases, elapsed times and counters. Logs and frozen credentials remain unchanged and are not copied into git. Physical results below are maintainer attestations; JSONL cannot independently prove relay movement or official-app socket continuity.

| Configuration | Order | Independently verified outcome |
| --- | --- | --- |
| Legacy | A → B; B → A | Both reproduced non-response type 14 reason 3, displacing the first session |
| SDK identical resource | A → B; B → A | Both reproduced reason 3; formatting alone did not resolve extrusion |
| SDK distinct resource, P5 | A → B | 15m 42.886s overlap through final correlated probe |
| SDK distinct resource, P6.1 | B → A | 15m 21.441s through final correlated probe |
| SDK distinct resource, P6.2 | A → B | 15m 24.168s through final correlated probe |

The distinct-resource files each show exactly two connection attempts, zero extrusion, zero unexpected disconnections and no automatic reconnect. Through the final correlated probe cutoff: 45/45 heartbeat acknowledgments (including pre-overlap heartbeats) and 12/12 exactly correlated probes, all status 10. The full P5 file contains one further acknowledged heartbeat after that cutoff: whole-file total is 46/46. Heartbeat totals must state the counting window.

**Timing correction:** the supplied P6.2 figure was 15m 26.021s and supplied combined figure 46m 30.348s. Using the same wall-clock cutoff (second session authentication to last correlated probe result) yields P6.2 924168 ms and combined 2788495 ms = **46m 28.495s**. P5 is 942886 ms and P6.1 921441 ms. Monotonic durations are respectively 942884, 921437 and 924166 ms; small clock differences do not explain the supplied P6.2 discrepancy. Operator stop times are later and are not these acceptance cutoffs. The supplied larger value remains unreconciled; it is not independently verified.

All six configuration/order combinations were covered. The maintainer shortened P6 to configuration/order coverage after sustained concurrency in both orders. The original three-repetitions-per-combination matrix was **not** completed. Procedural deviations include abbreviated preconnection dwell, missing initial manual heartbeat in P4.1 and some final validation commands before 15 minutes. These qualify the evidence and must accompany it.

## Official Cync app interoperability

The maintainer used the official iPad app and Mac diagnostic client with the same secondary account, cellular hotspot, iPad Bluetooth disabled and isolation from the home LAN. Production Homebridge was unchanged.

| Metric | P7.1 diagnostic first | P7.2 app first |
| --- | --- | --- |
| Diagnostic authenticated uptime through final probe | 16m 42.603s | 15m 59.695s |
| Physically confirmed relay operations (operator) | 6/6 | 6/6 |
| Heartbeat acknowledgments | 8/8 | 8/8 |
| Correlated probes, all status 10 | 3/3 | 3/3 |
| Extrusion / unexpected disconnect / extra connection attempts | 0 / 0 / 0 | 0 / 0 / 0 |

Both files show one diagnostic connection attempt. Apparent type 7 request/response traffic followed by type 4/type 8 traffic was temporally associated with physical operations. This is supporting traffic evidence, not independent confirmation of physical effects, controller attribution or uninterrupted official-app sockets. P7.1 final toggles occurred slightly before 15 minutes, with final heartbeat/probe afterward; P7.2 final physical operations and heartbeat/probe occurred after 15 minutes. All twelve relay operations were physically confirmed by the maintainer, including completed P7.2 acceptance.

## Conclusions and separate follow-ups

The controlled comparisons strongly support resource-sensitive session exclusivity, rather than an unconditional account-wide single-session rule. Same frozen authorization was retained; the distinct-resource SDK comparisons changed only resource identity between otherwise equivalent configurations. Exact server identity keys and eviction policy remain unknown. Production plugin control and synchronization are not established by diagnostic coexistence or app-operated relays.

All directly correlated type 10 probes returned status 10; controller reachability remains unverified. The unmatched P7.1 response at 2026-12-08T07:51:31.813Z was version 3, body length 1019, status 0. It is not an own-probe success. Origin, controller identity and routing remain unresolved. Follow up separately without speculative controller mapping, type 9 subscription or probe changes in this mitigation.

Strict TLS previously failed with CERT_HAS_EXPIRED. Existing relaxed TLS/plain TCP fallback has a separate transport-security risk; this work neither repairs the certificate nor changes downgrade policy. Session coexistence does not establish transport security.

## Protocol source references

See `issue-46-xlink-investigation.md`, `issue-46-apk-recovery.md`, `issue-46-p12-probe-variants.md`, `issue-46-p14-controller-routing.md` in the preserved investigation worktree. APK source references: PacketEncoder.java:59–74 doLoginBuffer; MessageHeader.java five-byte header; PacketDecoder.java:402 login status plus discarded second byte; XlinkTcpService.java:291–315 status-zero readiness and 15-second timeout; PacketDecoder.java:491,725–770 non-response type 14; XlinkCode.CLOUD_USER_EXTRUSION=3. Login status 3 is a different context. Literal login 02 has no assigned undocumented meaning. GEPhoneIdentifierProvider.java:32–39 supplies Android android_id separately from REST sign-in resource. The existing diagnostic SDK encoder provides the byte-exact reference; production keeps its tested 180-second heartbeat rather than adopting Android scheduling.

## Evidence preservation manifest

SHA-256 of the authorized files as reviewed; files remain outside the repository. These checksums establish the reviewed byte versions, not completeness or physical truth.

| File | SHA-256 |
| --- | --- |
| p3-legacy-ab-v1.jsonl | `10c33e9480ddbae2cb4f9f2dc37bf2938636d064dd923e2d8a0099756e23edbc` |
| p3-legacy-ba-v1.jsonl | `6509b1b398eb385a242e327f23dfbc4105dcff24e9d513343495ae348430ffa2` |
| p4-sdk-identical-ab-v1.jsonl | `149efebb8824ff29de45f66e6c079e55c2a907a27d6e9c0b1f2167ec6f3612ef` |
| p5-sdk-distinct-ab-v1.jsonl | `f65906f53769fe0f46ed9b3c49b58c188e1ddc06ea22eba2fb39338c17f72598` |
| p6-sdk-distinct-ba-v1.jsonl | `c177723efa706fbbd4b736d47dce0ced0204d579ae86b41e09ee4590772693b9` |
| p6-sdk-distinct-ab-v2.jsonl | `4b6fa11177192fa47a120149da9e41ddb7d6c2ddc5de237afa63146d602a5438` |
| p6-sdk-identical-ba-v1.jsonl | `e73c6cd25ec3427f502bb2ea9f96f66f21ed350003a1c2ad70cb8e1f11ee2b64` |
| p7-official-app-v1.jsonl | `b2fbfe248ad7c81e9abf3e7ef9de6f656eb0aad704d132be5d14afaa632310b0` |
| p7-official-app-reverse-v1.jsonl | `016899a5e6eb2f347925edaa873c1d0f5053d6c4d6e78010a2c9870e2b8041cb` |
