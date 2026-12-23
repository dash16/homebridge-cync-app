# State replay fixtures, schema version 1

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
| `schemaVersion` | Integer `1`. Increment for incompatible event/check semantics. |
| `name` | Human-readable scenario. File name is its stable test identifier. |
| `provenance` | `kind`: `synthetic`, `reconstructed`, or `captured`; `source`: report/reference URL; `timing`: exact explanation of which time data is measured or invented. Captured fixtures must identify redacted capture boundaries and clock resolution. |
| `devices` | Unique synthetic `id`, optional `deviceType` (default 101), and initial `state` fields from `CyncAccessoryContext.cync`. Defaults are On/brightness/last-nonzero 100, hue 0, saturation 100 and RGB mode. No accounts, accessory discovery or persistent configuration. |
| `controlledTransport` | If true, every successful transport-boundary call stays pending until a fixture explicitly resolves/rejects it. If false, calls resolve immediately. Disconnected sends always reject. |
| `events` | Already sorted by nonnegative integer `atMs`, then unique nonnegative `order`. Maximum time 60,000 ms. No implicit sorting. Same-time ordering is explicit, not array-order guesswork. |
| `checks` | Baseline assertions: `checkpoint`, dot `path`, expected `value`, optional numeric `tolerance`. Tiny floating-point tolerance is used for RGB-to-HSV roundoff, not color equivalence. |
| `expectedFailures` | Named desired-contract assertions at a checkpoint that currently fail. Each has `description` and `checks`. The baseline test asserts the failure is still reproducible; a separate executable Node TODO test asserts the desired result and visibly fails. |
| `revisionChecks` | Optional `base`/`pr52` arrays in the same format as `checks`. Only known, intentional revision differences belong here. |

Event payloads:

- `write`: `device`, `characteristic` (`On`, `Brightness`, `Hue`, `Saturation`, `ColorTemperature`), `value`. Calls the actual registered production setter without awaiting its completion before subsequent events.
- `lan`: `device`, `update` with only `on`, `brightnessPct`, `lastNonZeroBrightnessPct`, `rgb`, `colorTemperatureMired`. Calls the real LAN handler. Rejects fabricated origin/generation fields and delivery while disconnected.
- `resolve` / `reject`: zero-based `send` index. Settles a previously controlled call once. A rejection uses a fixed synthetic error.
- `disconnect` / `reconnect`: changes the fake transport's admission state. Retains in-flight calls so late callbacks can be exercised explicitly. Does not run Xlink/network/authentication recovery or fabricate automatic resync.
- `checkpoint`: unique `name`. Records after the event's microtasks drain. At a timer/event tie, due timers and their microtasks run **before** fixture events at that time. Use time −1/0/+1 to test the boundary.

Every fixture must finish its controlled calls and setter/restore operations. Missing terminal completions fail the baseline. Timers reset in `finally` even after an error. The harness records individual setter-operation IDs, transport-call IDs and production `powerCommandId`; it does not supply a generic production command generation that does not yet exist.

## Recorded surfaces and limits

`replay(t, fixture)` returns `{checkpoints, final, logs}`. Each snapshot contains virtual time, fake connectivity, sends and their outcomes, publications, setter completions, lifecycle events, and each device's cache, getter results and characteristic values. Snapshots are deep copies. The fake HAP value immediately reflects a client input; only calls to production `updateCharacteristic` enter `publications`. That distinction prevents claiming a simulated HAP input is a plugin publication. Real Homebridge HAP protocol behavior is not exercised.

The test uses Node mock `setTimeout` and `Date`, a monotonic integer virtual timeline, and a bounded 32-turn microtask drain between steps. `performance.now` is not replaced; inspected state paths do not use it. Time advances one millisecond at a time, allowing chained promises to schedule the 500 ms restore at its actual virtual start. If production grows longer promise chains, the drain budget must be reviewed; it is not an arbitrary-promise quiescence detector. Fixed source revision, ordered fixtures and a repeatability test constrain nondeterminism.

Transport calls here are the production setter's `TcpClient` method boundary, **not wire transmission or ACKs**. The double deliberately omits TCP queuing, rejection windows, controller retry, protocol encoding, socket teardown and authentication. Those have existing separate tests. Controlled resolution is a setter-level async completion, not a physical acknowledgement. Do not use these call timestamps to measure real send-to-settle latency. Polling and discovery are disabled; connection events model delivery/failure only.

The LAN test object inherits the compiled platform prototype but bypasses its constructor, supplying API/logger and device/show maps used by that path. The actual LAN handler, cache mutation, RGB/HSV conversion, show clearing and characteristic publication execute. TypeScript `private` is currently runtime-accessible. This test-only coupling is documented and may need adjustment if fields become JS `#private`. No production testability seam was added.

## Fixture inventory

| File | Focus |
| --- | --- |
| `52-white-baseline` | Expected RGB on base versus CT on PR52 for saturation zero. |
| `54-color-authority` | All reported RGB examples, intermediate/quantized reports, repeated settled report, external changes at synthetic 1.2 and 6 seconds. |
| `54-near-white-wrap` | Gray/near-gray HSV instability and 359°/0° boundary. |
| `54-group` | Three devices returning different approximations. |
| `54-supersession` | New color followed by an older-looking echo before final state. |
| `54-failure-reconnect` | Rejected disconnected send, admitted external state after reconnect. |
| `54-missing-reports` | No report after command completion; optimistic cache is not physical evidence. |
| `55-companion-restore` | Existing intentional suppression of companion Brightness 100 while restoring 8. Characterization, not yet classified as the reporter's root cause. |
| `55-stale-power-brightness` | Injected stale brightness and ON/OFF/ON; brightness 8 persists without later corrective reports. |
| `55-off-cancels-restore` | Existing power generation guard correctly cancels a restore before it starts. |
| `55-inflight-restore` | Restore already awaiting transport completes after newer OFF and rewrites brightness. |
| `55-mode-transitions` | RGB → CT → RGB with stale opposite-mode reports and genuine later OFF. |
| `55-late-failure` | Rejection of an older pending color send leaves newer requested hue intact. |
| `55-group-power-mode` | Independent power, stale brightness, color and CT on three type-101 devices. |
| `55-batch-boundaries` | 49/50 and 99/100 ms batching plus interleaved Hue/Brightness/Saturation. |
| `55-ambiguous-mode-frame` | Current RGB-then-CT publication order for a combined frame and temperature bounds. |
| `55-reconnect-old-completion` | Late restore callback across a simulated connection interruption. |

Expected failures are deliberately not “fixed” by changing fixture outcomes. When a focused production change addresses one, update its baseline assertion and remove its expected-failure designation in that change after inspecting the trace. A future desired assertion that unexpectedly passes causes the baseline's `assert.throws` to fail, forcing explicit review. A genuine harness/baseline mismatch is not a TODO and must fail the suite.
