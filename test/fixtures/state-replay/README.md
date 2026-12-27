# State replay fixtures, schema version 2

These fixtures drive the compiled production light setters and `CyncAppPlatform.handleLanUpdate`. They do not contain a reconciliation implementation. All identifiers are synthetic. Report-derived RGB values and symptom durations come from [#54](https://github.com/dash16/homebridge-cync-app/issues/54) and the [PR52 report](https://github.com/dash16/homebridge-cync-app/pull/52#issuecomment-7924274333); **no fixture is a captured hardware trace**. `reconstructed` means reported values/symptoms with invented event timing; `synthetic` includes adversarial cases not claimed to have occurred physically. Neither establishes packet age or external origin on the wire.

Run after building:

```sh
npm run build
node --test test/state-reconciliation.test.mjs
```

To replay another already compiled revision without changing the working tree:

```sh
CYNC_REPLAY_DIST=/absolute/path/to/pinned/dist CYNC_REPLAY_REVISION=pr52 node --test test/state-reconciliation.test.mjs
```

`base` is the default **white-mode** expectation profile (RGB at zero saturation); `pr52` expects the CT selection from `d9958025288cd3c64a86cea08d76169ff5cab52a`. The suite does not identify an arbitrary dist tree's revision automatically: verify the source SHA yourself. Both imports must come from the same compiled root. Profiles select only the zero-saturation difference, not which restoration contracts are expected to pass.

Issue #55 Phase 1 now requires the restoration completion guard for SR-55-04-C1 and SR-55-10-C1. Current fixtures must fail those positive contracts on unpatched historical revisions, regardless of the white-mode profile. To reproduce PR56's original seven-failure comparison of `2d3819e` and `d995802`, use the fixture/test versions from merged PR56 `e3964bd` as well as the selected compiled source. See the [Phase 1 report](../../../docs/issue-55-phase1-restore-completion.md) for the two promoted contracts and five remaining failures.

## Format

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Integer `2`. Required metadata and strict payload validation replace version 1; event timing and baseline outcomes are unchanged. |
| `scenarioId` | Stable `SR-52-NN`, `SR-54-NN` or `SR-55-NN` identifier. Preserve across file renames; do not reuse retired IDs. |
| `name` | Human-readable scenario; changing it does not change the scenario ID. |
| `disposition` | `characterization-only`, `expected-contract-failure`, `passing-contract`, or `intentional-revision-difference`. Must agree with contract assertions and revision profiles. |
| `comparison` | Recorded comparison: `same-on-base-and-pr52` or `intentional-pr52-white-mode-change`. The executed profile is reported separately; a single CI job does not rerun both pins. |
| `provenance` | `kind`: `synthetic`, `reconstructed`, or `captured`; `source`: report/reference URL; `timing`: exact explanation of which time data is measured or invented. Captured fixtures must identify redacted capture boundaries and clock resolution. |
| `devices` | Unique synthetic `id`, optional `deviceType` (default 101), and initial `state` fields from `CyncAccessoryContext.cync`. Defaults are On/brightness/last-nonzero 100, hue 0, saturation 100 and RGB mode. No accounts, accessory discovery or persistent configuration. |
| `controlledTransport` | If true, every successful transport-boundary call stays pending until a fixture explicitly resolves/rejects it. If false, calls resolve immediately. Disconnected sends always reject. |
| `events` | Already sorted by nonnegative integer `atMs`, then unique nonnegative `order`. Maximum time 60,000 ms. No implicit sorting. Same-time ordering is explicit, not array-order guesswork. |
| `checks` | Baseline assertions: `checkpoint`, dot `path`, expected `value`, optional numeric `tolerance`. Tiny floating-point tolerance is used for RGB-to-HSV roundoff, not color equivalence. |
| `expectedFailures` | Desired-contract assertions with a stable `<scenarioId>-C1` contract ID, `checkpoint`, `description` and nonempty `checks`. The baseline test asserts the failure is still reproducible; a separate executable Node TODO test asserts the desired result and visibly fails. |
| `passingContracts` | Optional array using exactly the expected-failure entry format. A fixed contract moves here with its ID and desired assertions preserved, and executes as a normal positive test. Contract IDs are unique across both arrays. With no remaining expected failures, its disposition is `passing-contract`. |
| `revisionChecks` | Optional `base`/`pr52` arrays in the same format as `checks`. Only known, intentional revision differences belong here. |

Event payloads:

- `write`: `device`, `characteristic` (`On`, `Brightness`, `Hue`, `Saturation`, `ColorTemperature`), `value`. Calls the actual registered production setter without awaiting its completion before subsequent events.
- `lan`: `device`, `update` with only `on`, `brightnessPct`, `lastNonZeroBrightnessPct`, `rgb`, `colorTemperatureMired`. Calls the real LAN handler. Rejects fabricated origin/generation fields and delivery while disconnected.
- `resolve` / `reject`: zero-based `send` index. Settles a previously controlled call once. A rejection uses a fixed synthetic error.
- `disconnect` / `reconnect`: changes the fake transport's admission state. Retains in-flight calls so late callbacks can be exercised explicitly. Does not run Xlink/network/authentication recovery or fabricate automatic resync.

Disconnect also invokes the real `TcpClient.disconnect()` cleanup/notification path. The harness uses a real client instance with send methods doubled and wires its invalidation observer to the production platform handler. Reconnect remains an admission toggle, not a real socket connection. Dedicated ownership lifecycle tests exercise actual socket close/error/reset listeners separately.
- `checkpoint`: unique `name`. Records after the event's microtasks drain. At a timer/event tie, due timers and their microtasks run **before** fixture events at that time. Use time −1/0/+1 to test the boundary.

Every fixture must finish its controlled calls and setter/restore operations. Missing terminal completions fail the baseline. Timers reset in `finally` even after an error. The harness records individual setter-operation IDs, transport-call IDs and production `powerCommandId`; it does not supply a generic production command generation that does not yet exist.

## Validation and result accounting

`state-replay-fixture.mjs` validates before any mocked timers or production setters run. Unknown/missing event-specific fields are rejected. All numbers must be finite: timeline 0–60,000 integer ms; order 0–9999 integer; device type 0–65535 integer; Hue 0–360; brightness/saturation 0–100; last-nonzero brightness 1–100; RGB exactly three integer channels 0–255. Power/mode fields are booleans, not truthy strings or numeric aliases. Raw positive CT 1–1000 mired intentionally permits the existing 100/900 clamp probes; the schema does not equate raw range with supported device CT range. Initial state follows the same rules. Devices are unique, bounded to 32 and use non-reserved synthetic identifiers. Checkpoint names are unique; assertion paths, finite expected values, nonnegative finite tolerances and contract IDs are validated.

Completion indices must be nonnegative safe integers in a controlled-transport fixture, follow a request declaration and occur only once each. During replay, references must identify a call that production actually produced and that remains pending. Future/unknown calls, already rejected disconnected calls and unresolved terminal calls fail. Static validation deliberately does not predict send counts or times by reimplementing batching. Malformed fixture and runtime-reference cases are tested independently, including payload-only negative cases without unrelated completion errors.

The [historical PR56 matrix](../../../docs/v0.8-state-replay-baseline.md#fixture-by-fixture-results-matrix) records each original disposition and both pinned outcomes; the [Phase 1 report](../../../docs/issue-55-phase1-restore-completion.md) records the current delta. Console/TAP names label remaining desired assertions **EXPECTED CONTRACT FAILURE (not a pass)** and promoted assertions **PASSING CONTRACT**. Accounting requires 17 passing characterizations, exactly five reproduced assertion failures and exactly two promoted contract passes. These are separate quantities: characterization matches known behavior; a positive contract satisfies a desired outcome; a TODO remains broken. Unexpected contract passes, duplicate IDs or infrastructure errors fail accounting. The expected-failure ID set is checked explicitly so unrelated failures cannot silently disappear.

On GitHub Actions, accounting appends the matrix, five pending IDs and two passing IDs to `GITHUB_STEP_SUMMARY`, explicitly noting PR56's seven-failure baseline. Workflows are unchanged. Each job identifies its selected profile and never claims that its single-profile run proves a fresh two-pin comparison. Repository-wide Node totals count support tests separately. Neither console nor job summary describes the five remaining TODOs as passes or complete fixes for #54/#55.

## Recorded surfaces and limits

`replay(t, fixture)` returns `{checkpoints, final, logs}`. Each snapshot contains virtual time, fake connectivity, sends and their outcomes, publications, setter completions, lifecycle events, and each device's cache, getter results and characteristic values. Snapshots are deep copies. The fake HAP value immediately reflects a client input; only calls to production `updateCharacteristic` enter `publications`. That distinction prevents claiming a simulated HAP input is a plugin publication. Real Homebridge HAP protocol behavior is not exercised.

The test uses Node mock `setTimeout` and `Date`, a monotonic integer virtual timeline, and a bounded 32-turn microtask drain between steps. `performance.now` is not replaced; inspected state paths do not use it. Time advances one millisecond at a time, allowing chained promises to schedule the 500 ms restore at its actual virtual start. A focused regression advances sparsely from request to 1000 ms: the actual power batch runs at 50 and its nested restore at 550. Delaying controlled power completion to 137 instead requires restore at 637, not 550 or 1000. A separate 549/550/551 boundary replay prevents a large bulk tick or missing microtask drain from accidentally postponing the nested timer. If production grows longer promise chains, the drain budget must be reviewed; it is not an arbitrary-promise quiescence detector. Fixed source revision, ordered fixtures and a repeatability test constrain nondeterminism.

Transport calls here are the production setter's `TcpClient` method boundary, **not wire transmission or ACKs**. Send doubles omit TCP queuing, rejection windows, controller retry, protocol encoding and live socket/authentication activity. Those have separate tests; real disconnect cleanup is now retained for ownership invalidation. Controlled resolution is a setter-level async completion, not a physical acknowledgement. Do not use these call timestamps to measure real send-to-settle latency. Polling and discovery are disabled.

The [bounded ownership implementation](../../../docs/issue-55-command-lifecycle-brightness.md) adds 28 positive replay/unit tests outside the historical fixture inventory. Original `SR-55-02-C1` and the other four TODOs remain unchanged: ownership ends at Brightness method completion, local HomeKit OFF/zero, invalidation, supersession or the 30-second ceiling, with no post-completion interval and no queued-work cancellation. Its requested/observed state and local tokens are volatile and are never attached to incoming LAN fixtures. One support ordering assertion now checks protected command input rather than the old contaminated input.

The LAN test object inherits the compiled platform prototype but bypasses its constructor, supplying API/logger and device/show maps used by that path. The actual LAN handler, cache mutation, RGB/HSV conversion, show clearing and characteristic publication execute. TypeScript `private` is currently runtime-accessible. This test-only coupling is documented and may need adjustment if fields become JS `#private`. No production testability seam was added.

## Fixture inventory

| Scenario ID | File | Focus |
| --- | --- | --- |
| SR-52-01 | `52-white-baseline` | Expected RGB on base versus CT on PR52 for saturation zero. |
| SR-54-01 | `54-color-authority` | All reported RGB examples, intermediate/quantized reports, repeated settled report, external changes at synthetic 1.2 and 6 seconds. |
| SR-54-02 | `54-near-white-wrap` | Gray/near-gray HSV instability and 359°/0° boundary. |
| SR-54-03 | `54-group` | Three devices returning different approximations. |
| SR-54-04 | `54-supersession` | New color followed by an older-looking echo before final state. |
| SR-54-05 | `54-failure-reconnect` | Rejected disconnected send, admitted external state after reconnect. |
| SR-54-06 | `54-missing-reports` | No report after command completion; optimistic cache is not physical evidence. |
| SR-55-01 | `55-companion-restore` | Existing intentional suppression of companion Brightness 100 while restoring 8. Characterization, not yet classified as the reporter's root cause. |
| SR-55-02 | `55-stale-power-brightness` | Injected stale brightness and ON/OFF/ON; brightness 8 persists without later corrective reports. |
| SR-55-03 | `55-off-cancels-restore` | Existing power generation guard correctly cancels a restore before it starts. |
| SR-55-04 | `55-inflight-restore` | Restore already awaiting transport completes after newer OFF; Phase 1 preserves the newer zero brightness. |
| SR-55-05 | `55-mode-transitions` | RGB → CT → RGB with stale opposite-mode reports and genuine later OFF. |
| SR-55-06 | `55-late-failure` | Rejection of an older pending color send leaves newer requested hue intact. |
| SR-55-07 | `55-group-power-mode` | Independent power, stale brightness, color and CT on three type-101 devices. |
| SR-55-08 | `55-batch-boundaries` | 49/50 and 99/100 ms batching plus interleaved Hue/Brightness/Saturation. |
| SR-55-09 | `55-ambiguous-mode-frame` | Current RGB-then-CT publication order for a combined frame and temperature bounds. |
| SR-55-10 | `55-reconnect-old-completion` | Late restore across simulated interruption preserves subsequently observed OFF state. |

Expected failures are not “fixed” by weakening desired assertions. When a production change demonstrably addresses one, move its unchanged entry to `passingContracts`, update only the affected baseline assertion, and deliberately update accounting's reviewed ID sets. Keep its scenario and contract IDs. An unexpectedly passing TODO still fails the baseline's `assert.throws`; a failing promoted contract is an ordinary failure. A genuine harness/baseline mismatch is never an accepted TODO.

Four follow-up LAN OFF tests trace ownership through Hue/CT and method completion, with OFF-only and OFF-plus-zero controls. Observed OFF publishes power independently and retains the bounded brightness owner; unlike accepted local OFF/zero, it does not discard held brightness. See the design document’s boundary trace and rationale.
