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

`base` is the default expectation profile for `2d3819e42d7cee9b5b4b611aeb53d77dd2b8c666`; `pr52` covers `d9958025288cd3c64a86cea08d76169ff5cab52a`. The suite does not identify an arbitrary dist tree's revision automatically: verify the source SHA yourself. Only the zero-saturation fixture has different expected results across these pins. Do not choose a profile merely to silence a mismatch. Both imports must come from the same compiled root.

## Format

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Integer `2`. Required metadata and strict payload validation replace version 1; event timing and baseline outcomes are unchanged. |
| `scenarioId` | Stable `SR-52-NN`, `SR-54-NN` or `SR-55-NN` identifier. Preserve across file renames; do not reuse retired IDs. |
| `name` | Human-readable scenario; changing it does not change the scenario ID. |
| `disposition` | `characterization-only`, `expected-contract-failure`, or `intentional-revision-difference`. Must agree with expected failures and revision profiles. |
| `comparison` | Recorded comparison: `same-on-base-and-pr52` or `intentional-pr52-white-mode-change`. The executed profile is reported separately; a single CI job does not rerun both pins. |
| `provenance` | `kind`: `synthetic`, `reconstructed`, or `captured`; `source`: report/reference URL; `timing`: exact explanation of which time data is measured or invented. Captured fixtures must identify redacted capture boundaries and clock resolution. |
| `devices` | Unique synthetic `id`, optional `deviceType` (default 101), and initial `state` fields from `CyncAccessoryContext.cync`. Defaults are On/brightness/last-nonzero 100, hue 0, saturation 100 and RGB mode. No accounts, accessory discovery or persistent configuration. |
| `controlledTransport` | If true, every successful transport-boundary call stays pending until a fixture explicitly resolves/rejects it. If false, calls resolve immediately. Disconnected sends always reject. |
| `events` | Already sorted by nonnegative integer `atMs`, then unique nonnegative `order`. Maximum time 60,000 ms. No implicit sorting. Same-time ordering is explicit, not array-order guesswork. |
| `checks` | Baseline assertions: `checkpoint`, dot `path`, expected `value`, optional numeric `tolerance`. Tiny floating-point tolerance is used for RGB-to-HSV roundoff, not color equivalence. |
| `expectedFailures` | Desired-contract assertions with a stable `<scenarioId>-C1` contract ID, `checkpoint`, `description` and nonempty `checks`. The baseline test asserts the failure is still reproducible; a separate executable Node TODO test asserts the desired result and visibly fails. |
| `revisionChecks` | Optional `base`/`pr52` arrays in the same format as `checks`. Only known, intentional revision differences belong here. |

Event payloads:

- `write`: `device`, `characteristic` (`On`, `Brightness`, `Hue`, `Saturation`, `ColorTemperature`), `value`. Calls the actual registered production setter without awaiting its completion before subsequent events.
- `lan`: `device`, `update` with only `on`, `brightnessPct`, `lastNonZeroBrightnessPct`, `rgb`, `colorTemperatureMired`. Calls the real LAN handler. Rejects fabricated origin/generation fields and delivery while disconnected.
- `resolve` / `reject`: zero-based `send` index. Settles a previously controlled call once. A rejection uses a fixed synthetic error.
- `disconnect` / `reconnect`: changes the fake transport's admission state. Retains in-flight calls so late callbacks can be exercised explicitly. Does not run Xlink/network/authentication recovery or fabricate automatic resync.
- `checkpoint`: unique `name`. Records after the event's microtasks drain. At a timer/event tie, due timers and their microtasks run **before** fixture events at that time. Use time −1/0/+1 to test the boundary.

Every fixture must finish its controlled calls and setter/restore operations. Missing terminal completions fail the baseline. Timers reset in `finally` even after an error. The harness records individual setter-operation IDs, transport-call IDs and production `powerCommandId`; it does not supply a generic production command generation that does not yet exist.

## Validation and result accounting

`state-replay-fixture.mjs` validates before any mocked timers or production setters run. Unknown/missing event-specific fields are rejected. All numbers must be finite: timeline 0–60,000 integer ms; order 0–9999 integer; device type 0–65535 integer; Hue 0–360; brightness/saturation 0–100; last-nonzero brightness 1–100; RGB exactly three integer channels 0–255. Power/mode fields are booleans, not truthy strings or numeric aliases. Raw positive CT 1–1000 mired intentionally permits the existing 100/900 clamp probes; the schema does not equate raw range with supported device CT range. Initial state follows the same rules. Devices are unique, bounded to 32 and use non-reserved synthetic identifiers. Checkpoint names are unique; assertion paths, finite expected values, nonnegative finite tolerances and contract IDs are validated.

Completion indices must be nonnegative safe integers in a controlled-transport fixture, follow a request declaration and occur only once each. During replay, references must identify a call that production actually produced and that remains pending. Future/unknown calls, already rejected disconnected calls and unresolved terminal calls fail. Static validation deliberately does not predict send counts or times by reimplementing batching. Malformed fixture and runtime-reference cases are tested independently, including payload-only negative cases without unrelated completion errors.

The [fixture-by-fixture baseline matrix](../../../docs/v0.8-state-replay-baseline.md#fixture-by-fixture-results-matrix) records each disposition and both pinned outcomes. Console/TAP names include scenario IDs and label desired assertions **EXPECTED CONTRACT FAILURE (not a pass)**. An accounting test requires 17 successful baseline characterizations and exactly seven actually reproduced assertion failures. These are different quantities: the former passes because current behavior is known; the latter remains broken production contracts. Unexpected contract passes or infrastructure errors fail accounting rather than being accepted as ordinary TODO success.

On GitHub Actions, the same accounting output appends a Markdown matrix and all seven contract IDs to `GITHUB_STEP_SUMMARY`. This is a test-only reporting side effect; workflows are unchanged. Each job identifies its selected profile and never claims that its single-profile run proves a fresh two-pin comparison. Repository-wide Node totals count support tests separately. Neither console nor job summary describes seven TODOs as passes or fixes for #54/#55.

## Recorded surfaces and limits

`replay(t, fixture)` returns `{checkpoints, final, logs}`. Each snapshot contains virtual time, fake connectivity, sends and their outcomes, publications, setter completions, lifecycle events, and each device's cache, getter results and characteristic values. Snapshots are deep copies. The fake HAP value immediately reflects a client input; only calls to production `updateCharacteristic` enter `publications`. That distinction prevents claiming a simulated HAP input is a plugin publication. Real Homebridge HAP protocol behavior is not exercised.

The test uses Node mock `setTimeout` and `Date`, a monotonic integer virtual timeline, and a bounded 32-turn microtask drain between steps. `performance.now` is not replaced; inspected state paths do not use it. Time advances one millisecond at a time, allowing chained promises to schedule the 500 ms restore at its actual virtual start. A focused regression advances sparsely from request to 1000 ms: the actual power batch runs at 50 and its nested restore at 550. Delaying controlled power completion to 137 instead requires restore at 637, not 550 or 1000. A separate 549/550/551 boundary replay prevents a large bulk tick or missing microtask drain from accidentally postponing the nested timer. If production grows longer promise chains, the drain budget must be reviewed; it is not an arbitrary-promise quiescence detector. Fixed source revision, ordered fixtures and a repeatability test constrain nondeterminism.

Transport calls here are the production setter's `TcpClient` method boundary, **not wire transmission or ACKs**. The double deliberately omits TCP queuing, rejection windows, controller retry, protocol encoding, socket teardown and authentication. Those have existing separate tests. Controlled resolution is a setter-level async completion, not a physical acknowledgement. Do not use these call timestamps to measure real send-to-settle latency. Polling and discovery are disabled; connection events model delivery/failure only.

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
| SR-55-04 | `55-inflight-restore` | Restore already awaiting transport completes after newer OFF and rewrites brightness. |
| SR-55-05 | `55-mode-transitions` | RGB → CT → RGB with stale opposite-mode reports and genuine later OFF. |
| SR-55-06 | `55-late-failure` | Rejection of an older pending color send leaves newer requested hue intact. |
| SR-55-07 | `55-group-power-mode` | Independent power, stale brightness, color and CT on three type-101 devices. |
| SR-55-08 | `55-batch-boundaries` | 49/50 and 99/100 ms batching plus interleaved Hue/Brightness/Saturation. |
| SR-55-09 | `55-ambiguous-mode-frame` | Current RGB-then-CT publication order for a combined frame and temperature bounds. |
| SR-55-10 | `55-reconnect-old-completion` | Late restore callback across a simulated connection interruption. |

Expected failures are deliberately not “fixed” by changing fixture outcomes. When a focused production change addresses one, update its baseline assertion and remove its expected-failure designation in that change after inspecting the trace. A future desired assertion that unexpectedly passes causes the baseline's `assert.throws` to fail, forcing explicit review. A genuine harness/baseline mismatch is not a TODO and must fail the suite.
