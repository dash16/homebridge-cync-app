# Issue #55 Phase 1 — stale brightness restore completion

Target: v0.8. Base: current `main` at `e3964bde351b088c00d4b5a4b354e6f0f5953951` (merged PR56). This phase fixes only the post-transport restoration callback. It does not close [#55](https://github.com/dash16/homebridge-cync-app/issues/55), implement #54 reconciliation, merge PR52/PR53 or establish physical acceptance.

## Root cause and minimal change

`src/cync/cync-light-accessory.ts::restoreBrightnessAfterPowerOn` awaited either `setBrightness` or `setColorTemperature`, then unconditionally assigned `cyncMeta.brightness` and `cyncMeta.lastNonZeroBrightness`. The On setter checked `pendingPowerOnRestore.commandId`, `powerCommandId` and cached On before calling this helper, but a later command could arrive during transport. That earlier check did not protect the post-await assignments.

The production diff adds one parameter carrying the already captured `powerCommandId`, passes it at the existing call site, and places this synchronous guard immediately before both cache assignments:

```ts
if (cyncMeta.powerCommandId !== powerCommandId || cyncMeta.on !== true) {
	return;
}
```

The existing pre-restoration check is unchanged. Current generation and cached On are checked again after successful transport. No new state tracking, publications, timers, retries, commands or dependencies are introduced. CT/RGB selection and the 50/300/500 ms timings are unchanged.

Generation alone handles newer local On, Brightness, Hue, Saturation and CT setters, all of which advance `powerCommandId` (except the intentionally suppressed companion Brightness 100 path). It is insufficient for PR56's reconnect fixture: a LAN OFF does not advance that generation. Rechecking the same existing On predicate used before restoration preserves the observed OFF without adding an epoch or modifying LAN reconciliation. This is not a general detector of disconnection or remote command supersession.

There are no HomeKit characteristic publications in the helper or its successful completion continuation. Guarding both cache writes also keeps later getter results from acquiring stale brightness. Regression tests compare complete device snapshots and characteristic-publication histories around late completions; none gains a stale callback publication. Existing transport-error propagation remains intact.

## Every asynchronous boundary and state mutation

| Boundary | Before await / scheduling | After successful await | Rejection / supersession |
| --- | --- | --- | --- |
| On setter → `await queueLightWrite('power')` | Select prior nonzero restore value; set optimistic On and, when needed, brightness; retain last-nonzero; increment and capture `powerCommandId`; set per-accessory pending restore. | For a captured On, begin the existing restoration delay when the selected value is 1–99. A captured OFF clears active shows through the existing path. No restored brightness is committed here. | Existing catch clears only a pending restore with this captured ID, logs and throws a HAP communication error. Newer pending restores are not cleared. |
| `queueLightWrite` → fixed 50 ms `setTimeout` (scheduling boundary) | Snapshot requested context and coalesce pending writes. Explicit OFF/zero in the same batch keeps cached On/brightness false/zero under existing rules. | Clear the pending batch at flush; select its existing power, RGB, CT or brightness transport call. | This phase does not change batching, packet selection or late snapshots. |
| Batch `send()` → `await` the chosen TCP method | Use the captured batch state to call `setSwitchState`, `setColor`, `setColorTemperature` or `setBrightness`; no restoration-success cache write. | Resolve batch waiters, resuming the On setter. TCP's existing queuing/rejection behavior remains below this boundary. | Reject batch waiters; the On setter's existing catch handles the rejection. |
| On setter → `await delay(500)` | Wait begins after the power batch resolves, not at setter entry. No cache writes during this wait. | Check pending ID, current `powerCommandId` and current On; only then call restoration. | A superseded generation or observed OFF prevents restoration from starting. This precheck is preserved exactly. |
| Helper → `await setColorTemperature(...)` **or** `await setBrightness(...)` | Read mode, device ID/type, CT/RGB and captured brightness; log and submit one existing restore call. Neither branch writes successful restored cache state before its await. | **New:** compare captured/current generation and require On still true. Only a current completion writes brightness and last-nonzero, synchronously with no intervening await. | Rejection skips the guard and all success assignments and propagates to the existing caller catch. A superseded successful completion returns without those assignments. Already submitted transport effects are not cancelled. |
| On setter → `await restoreBrightnessAfterPowerOn(...)` | Existing precheck has passed; helper may be pending while other setters or reports update context. | Clear pending restore only if its ID still matches this call; retain existing `markDeviceSeen`. No restored brightness or HomeKit characteristic is written by this continuation. | Existing catch clears only matching pending state and propagates the error. No stale success cache assignments occur on rejection. |

The generation can change during an await, but no other JavaScript task can interleave between the new guard and the two synchronous cache assignments. `markDeviceSeen` behavior is unchanged and is not a new physical-confirmation signal.

## Replay evidence and regression coverage

The new focused test file uses PR56's actual-setter/actual-LAN-handler harness. Before changing production, its 11 cases ran on unmodified `main`: **6 passed and 5 failed**. The five failures were late RGB completion, late CT completion, rapid ON/OFF/ON, simulated reconnect with observed OFF and grouped-device isolation. After the guard, **all 11 pass**. Their input timings remain synthetic; no physical device or account was used.

| Required scenario | Observed before / accepted after |
| --- | --- |
| Normal Off → On | RGB and CT both retain the power call at 50 ms, restoration at 550 ms after power resolves at 50, and brightness/last-nonzero 8. Both pass before and after. CT remains at 300 mired. |
| OFF before restoration starts | Generation changes before the 500 ms delay ends; only the two original power/combined calls occur. No restore is sent; cached OFF/zero is retained. Passes before and after. |
| OFF while restore awaits transport | Restore starts at 550; newer OFF/zero arrives at 600; old restore resolves at 700. Previously cached brightness became 8; it now stays 0 and On stays false. No extra characteristic publications or commands. Both RGB and CT branches are tested. |
| Restoration rejects | A brightness-25 observation during the pending restore remains 25 after rejection; the old setter reports rejection and performs no success writes. Both RGB and CT are tested. A separate rejected old restore also leaves newer OFF/zero unchanged. |
| Rapid ON/OFF/ON | New On has generation 4 and selected restore value 25. At the old completion, both On predicates are true, so the generation comparison is essential: cache/last-nonzero now remain 25 rather than becoming 8. The newer legitimate restore still sends at 1210 and completes normally. |
| Simulated disconnect | Reconnect delivers observed OFF/zero with last-nonzero 42, generation still 1. Previously the old completion replaced brightness/last-nonzero with 8. Both now remain 0/42, with no new publication. The On comparison is essential here; this does not test real socket teardown. |
| Independent grouped devices | Two type-101 devices start restoration separately. Device A's newer OFF retains zero when its old restore completes; device B's legitimate restoration retains 25. No shared generation or cross-device cache mutation. |

The targeted suite also verifies exactly the existing command counts. PR56's nested timer tests, pre-start cancellation fixture and companion Brightness-100 suppression fixture remain passing.

## Two promoted contracts; five still failing

The fixture event streams are preserved. Two baseline brightness checks change from the old incorrect 8 to the desired 0. Their unchanged desired assertions and stable IDs move from `expectedFailures` to `passingContracts` and run as ordinary positive tests:

| Contract | PR56 | Phase 1 |
| --- | --- | --- |
| `SR-55-04-C1` | Late restore after newer OFF overwrites brightness; expected failure. | Passing contract: newer zero is preserved. |
| `SR-55-10-C1` | Late restore after simulated reconnect overwrites observed OFF brightness; expected failure. | Passing contract: observed zero is preserved. |

No unrelated expected failure is removed or weakened. Accounting explicitly requires the remaining IDs:

- `SR-54-01-C1`: intermediate RGB fade repeatedly replaces requested hue.
- `SR-54-04-C1`: old-looking color echo overrides newer requested color.
- `SR-55-02-C1`: injected stale brightness contaminates later local appearance calculations.
- `SR-55-05-C1`: stale RGB report reclaims a newer CT mode.
- `SR-55-05-C2`: stale CT report reclaims a newer RGB mode.

CI output separates the five remaining TODO failures from the two passing contracts and from the 17 passing fixture characterizations. The [original PR56 report](v0.8-state-replay-baseline.md) and two-pin seven-failure evidence remain historical records. Current positive assertions intentionally fail against an unpatched old source tree.

## Remaining scope and hardware recommendations

This phase does not fix LAN power flapping, stale LAN brightness/mode overwrites, #54 settling/quantization, or the existing companion Brightness-100 suppression policy. Same-generation remote brightness changes while On remains true are not given new ownership rules. Disconnect by itself does not create a new generation or cancel transport work; the simulated case passes because observed OFF invalidates restoration. Actual TCP completion ordering and HAP client behavior require operator verification. An already submitted restore packet cannot be recalled by skipping its completion's cache writes, so this change does not guarantee physical command ordering or physical OFF.

For a future approved test, use a pinned candidate on a backed-up installation and retain the prior package/storage for rollback. Check individual and grouped type-101 bulbs in RGB and CT: normal dimmed Off → On, OFF before/around restoration, rapid ON/OFF/ON and a supported restart/network recovery. Observe the physical light and Home state separately, including the final OFF and a subsequent legitimate On at the remembered brightness. Retest companion 100 behavior without assuming a policy change. Record actual package SHA, models, timestamps, commands and returned state; a transport ACK is not physical acceptance. Do not deliberately invalidate credentials, collide identities or clear pairing/cache files. No live tests, package publication or installation were performed for this PR.

Rollback is the focused production/test change or reinstatement of the saved previous package with Homebridge storage intact. No persistent schema or identity migration is introduced.

## Validation

Local validation on Node v24.21.0:

| Check | Result |
| --- | --- |
| New focused tests before the fix, using unmodified `main` production code | 11 total: 6 pass, 5 fail. The failures exercise late RGB/CT completion, rapid ON/OFF/ON, reconnect with observed OFF and grouped isolation. |
| Same focused tests after the fix | 11/11 pass. |
| Full repository `npm test`, including TypeScript build | 219 total: 214 pass, 5 expected TODO failures, 0 unexpected failures/skips/cancellations. |
| Explicit `npm run build` | PASS. |
| `npm run lint` | PASS, zero warnings. |
| Replay/contract/schema + new Phase 1 + existing `issue41-baseline` brightness/power tests | 111 total: 106 pass, the same 5 expected TODO failures, 0 unexpected failures. |
| Whitespace and production scope | PASS; production diff is six added lines in the light accessory file. No other production modules, timings, package metadata or workflows changed. |

Compared with PR56's 200 pass / 7 TODO baseline, two existing TODO tests become ordinary passing contract tests, eleven focused regression tests and one schema validation test are added: 200 + 2 + 11 + 1 = 214 passes; 7 − 2 = 5 expected failures remain. The five are excluded production work, not passing desired contracts. Their exact ID set is asserted so a different failure cannot silently disappear.
