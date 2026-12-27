# Issue #55 — bounded command-lifecycle brightness ownership

Target: v0.8. Base: `main` at `1ff600b6b88b2894c9c67f4e07a60e47cc0d765d`, including PR56 and PR57. This implements the approved limited Option B: protection during an accepted brightness operation, ending no later than 30 seconds from acceptance. The ceiling bounds **ownership only**. It does not cancel transport, confirm brightness or create a post-completion settling interval.

## Root cause and ownership boundary

`platform.ts::handleLanUpdate` previously wrote reported brightness and positive remembered brightness directly into the same context used by local setters. Hue/Saturation/CT then read that context to construct commands. A report arriving before the 50 ms flush could also contaminate a companion setter that replaced the pending batch snapshot.

The new `cync/brightness-ownership.ts` keeps a volatile record in a `WeakMap` keyed by the actual accessory context. It holds an opaque local request token, requested brightness, folded observations, one publication callback and one fixed timer. It adds no persisted fields, device identities or protocol generation assumptions. Different devices, platform instances and storage roots do not share an owner merely because they share a device ID.

```mermaid
flowchart TD
    Request[HomeKit Brightness] --> Suppression[Existing companion-100 check]
    Suppression -->|accepted positive request| Owner[Local token + requested brightness + fixed 30s timer]
    Suppression -->|suppressed| Existing[Existing restore behavior; no owner renewal]
    Owner --> Calculations[Hue / Saturation / CT and batch snapshot use requested brightness]
    Calculations --> Queue[Unchanged TCP queue and delivery]
    Reports[LAN brightness observations] --> Active{Owner active?}
    Active -->|yes| Held[Fold observed brightness and remembered level separately]
    Active -->|no| Normal[Existing cache and characteristic update rules]
    Queue -->|method settles, no physical confirmation| End[End matching ownership]
    Ceiling[30s / OFF / zero / lifecycle invalidation] --> End
    End --> Authority[Latest held observation becomes authoritative; no transport cancellation]
```

## Lifecycle rules

- A positive Brightness request starts ownership **after** validation and the unchanged companion-100 suppression check, before optimistic cache mutation and batching. Accepted zero ends old ownership and follows the existing zero/OFF behavior instead of starting a new owner.
- A newer accepted positive request replaces the token and gets its own acceptance-based ceiling. Existing held observations carry forward as observations, not command input. Old completion/timer callbacks cannot release the replacement.
- While owned, validated brightness reports are folded into separate observed brightness/last-nonzero fields. They do not replace effective requested brightness or publish an intermediate Brightness characteristic. Power, RGB and CT report handling are unchanged.
- Hue/Saturation/CT calculations and pending batch snapshots read requested brightness while owned. These writes do not renew ownership. Their independent transport calls can remain pending after the corresponding Brightness operation completes; that does not extend the original owner.
- The Brightness setter ends its matching token in `finally` after the existing batch/transport promise settles, including rejection and existing resolved non-send paths. No method resolution is labelled physical success.
- Completion, rejection, expiry and connection invalidation release protection and commit any held observations using the original rounded/clamped brightness and remembered-value semantics. With no held observation, ownership still ends; the optimistic cached value remains unconfirmed and subsequent reports are admitted normally.
- Local explicit OFF/zero discards old held observations before applying the new local state. An older positive report cannot be reapplied by that request's late completion. Remembered nonzero brightness is not erased by zero.
- One fixed `setTimeout(30_000)` starts at acceptance. Reports, Hue/Saturation/CT, On writes and suppressed companion 100 do not rearm it. A timer belongs to one token, so a prior request's deadline cannot expire a newer request.

Partial reports retain their arrival-order semantics. For example, a positive brightness-8 observation followed by a remembered-only 25 observation releases as brightness 8 / remembered 25, not 8 / 8. Brightness zero publishes the remembered value where the existing handler did so. Fan handling and RGB/CT mode selection are outside this owner.

## Real lifecycle invalidation; unchanged transport work

`TcpClient.onConnectionInvalidated` is a passive observer hook. Existing session-reset paths (connection establishment/reset, established socket close and explicit disconnect) and current-socket error notify observers. The platform releases owners for its mapped contexts. Observer exceptions are isolated so they cannot prevent original transport cleanup; duplicate error/close notifications are harmless once the owner is gone. A connection reset does not rearm an old owner.

The replay transport now retains the real `TcpClient` lifecycle/reset methods while doubling only its send methods. Replay disconnect invokes the actual disconnect path. Additional tests drive the real socket-close/error listeners and platform invalidation method; they do not rely solely on a fake disconnected flag. Reconnect in replay remains simulated and does not authenticate or open a network connection.

The queue, controller retry sender, brightness delivery method and power/combo packet builders were compared against main and remain identical. No admission limits, command cancellation, abort checks, transport deadline, retries or delivery reordering were added. The existing 50/300/500 ms constants, authentication and identities are unchanged.

At 30-second ownership expiry an underlying queued or in-flight TCP promise can still be pending. It stays queued. It may later submit its original packet and complete; the old ownership token cannot reclaim protection or clear a newer owner. Already queued work may therefore affect the physical device later. This is the expressly approved limit, not a promise of physical OFF, queue liveness or expired-command suppression. Like the other JavaScript timers, expiry is processed by the event loop; it is not a real-time hardware cutoff.

## Before/after replay evidence

The same 15 focused replay tests ran against a separately compiled export of unmodified `1ff600b` and this implementation, using actual production setters/LAN handling and controlled software timelines:

| Source | Result |
| --- | --- |
| Unmodified main | 2 pass, 13 fail. Failures expose pre-flush/in-flight contamination, missing protected rejection/OFF/group/lifecycle behavior and lack of the approved ceiling. |
| Ownership implementation | 15/15 pass. |

The passing tests cover:

- Hue, Saturation and CT before flush: request 100, observe 8, calculate using 100 and keep the 50 ms flush. Held 8 becomes authoritative when that batch settles.
- The same three calculations during a pending transport request: outgoing brightness remains 100; method completion immediately admits held 8, followed by an external 25 without a grace interval.
- No-report normal completion, newer positive supersession, OFF/zero, rejection and independent grouped type-101 devices.
- Actual disconnect invalidation, reconnect and old completion while a newer owner exists.
- Expiry at **29,999 / 30,000 / 30,001 ms**, with reports and Hue/Saturation/CT writes unable to renew it. The original transport operation is still pending at expiry and subsequently resolves normally.
- Companion 100 suppression during an On restoration, with no new owner or renewal; an old acceptance deadline cannot expire a newer accepted request.

Nine additional unit/integration tests exercise real close/error/disconnect/reset notifications, observer error isolation, a real resolved non-send, no-feedback expiry, partial reports, original normalization/clamping and actual queued work after expiry. In the queue test, a stalled predecessor is fault-injected, ownership expires, a newer owner begins, the predecessor is released and the **real** brightness method writes its original brightness-100 packet after expiry. Its later completion leaves the newer requested 60 protected. No actual socket or account is used.

These are synthetic software observations, not brightness/fade timing measurements or physical acceptance. The approved 30 seconds is an operational ownership safety ceiling, not an empirical settling duration.

## Preserved contracts and scope

All 17 versioned fixture inputs and assertions remain unchanged, including original `SR-55-02-C1`. That fixture's brightness request completes at 110 ms; its report arrives at 150 ms, after this owner has ended, so it intentionally still fails. No assertion was weakened or promoted to make Option B appear to solve post-completion reconciliation.

The five expected failures remain exactly `SR-54-01-C1`, `SR-54-04-C1`, `SR-55-02-C1`, `SR-55-05-C1` and `SR-55-05-C2`. PR57's `SR-55-04-C1` and `SR-55-10-C1` remain positive passing contracts, together with its restoration regression suite.

One existing harness-ordering support test now expects a protected request to send 100 rather than the old contaminated 8. It still checks event order: a report during ownership publishes at completion; a report preceding ownership publishes immediately. It is not one of the retained expected failures.

No #54 color settling, general power/mode reconciliation, white-mode threshold change or companion-100 policy change is included. A raw reported On or RGB/CT field retains its existing behavior even while brightness is held. Old transport callbacks retain existing liveness marking; they cannot restore brightness ownership. Real HAP client concurrency/rendering and physical delivery ordering are not established by these doubles.

## Validation

Local validation on Node v24.21.0:

| Check | Result |
| --- | --- |
| Full `npm test`, including TypeScript build | 247 total: **242 pass, 5 expected TODO failures, 0 unexpected failures**; no skips/cancellations. |
| Explicit TypeScript build / full lint | PASS / PASS, zero lint warnings. |
| Replay/schema/PR57/existing brightness-power plus ownership suites | 139 total: **134 pass, same 5 expected failures, 0 unexpected failures**. |
| New focused ownership replay before / after | 2 pass + 13 fail on main / 15 pass + 0 fail with ownership. |
| New unit/lifecycle/actual queued-work tests | 9/9 pass. |
| Follow-up incoming LAN OFF tests | 4/4 pass; no production change. |
| Queue/retry/delivery/encoders and retained fixtures | Exact-source comparison against main passes; all original versioned fixtures remain unchanged. |

The five TODO failures remain distinct from passing tests and from the 28 new positive ownership tests. Compared with main's 214 passes and five TODOs, this branch has 242 passes and the same five TODOs. No stale post-completion/color contract was silently promoted.

## Operator capture plan and rollback

No install, publication, merge or live hardware/account test was performed. For a later approved pinned build, preserve the prior package and Homebridge storage. Compare individual/grouped type-101 RGB/CT brightness changes, rapid accepted requests, explicit OFF/zero and the existing companion-100 restoration behavior. Time local acceptance, batch flush, queue wait, actual writes, method completion, external dimming and returned brightness separately. A method completion or On/off feedback is not physical brightness confirmation.

Test connection recovery and verify new external reports synchronize after ownership ends. Do not fault-stall a production queue; ceiling/late-delivery faults belong in the offline harness. In an approved capture, distinguish incoming observed brightness from requested brightness, annotate deliberate external actions separately, redact identifiers and credentials, and verify physical appearance/Home state without assuming packet origin. No incoming report is assigned a synthetic generation.

Rollback is reversion of this focused change or restoration of the previous package with storage retained. Ownership exists only in memory and is invalidated on transport reset or lost on restart; no persistent migration, credential reset, identity deletion or accessory re-pairing is needed.

## Follow-up: incoming LAN OFF during ownership

The review scenario is covered for both Hue and CT in `test/brightness-ownership-lan-off.test.mjs`, using actual setters/LAN handling and controlled transport completion. Both start on at brightness/remembered 40. The following are confirmed software observations on PR58, not conclusions about packet origin or physical power:

| Boundary | Cached On / brightness / remembered | Getters On / Brightness | Outgoing work / plugin publications |
| --- | --- | --- | --- |
| Brightness 100 accepted at 0 ms | true / 100 / 100 | true / 100 | No send until existing 50 ms flush; no plugin publication. HAP client input is 100. |
| Original method pending after 50 ms | true / 100 / 100 | true / 100 | `setBrightness(a, 100, 101, {colorActive:true, rgb:undefined})` pending. |
| LAN brightness 8 at 100 ms | true / 100 / 100 | true / 100 | Held observation 8; no publication or added send. |
| LAN OFF at 120 ms | false / 100 / 100 | false / 100 | Publish On=false immediately; original transport remains pending. |
| Hue 120 or CT 300 accepted at 150 ms | true / 100 / 100 | true / 100 | Existing setter optimistically turns cache on; no On publication. |
| Appearance batch flush at 200 ms | true / 100 / 100 | true / 100 | Hue sends RGB (0,255,0), brightness 100, type 101; CT sends mired 300, brightness 100, range 153–500, inverted tone, type 101. Both original and appearance methods pending. |
| Original completion at 300 ms | true / 8 / 8 | true / 8 | Release held observation and publish Brightness=8; no On mutation/publication or extra send. Appearance method still pending. |
| Appearance completion at 400 ms | true / 8 / 8 | true / 8 | No further mutation or publication; no reclaimed ownership. |

**Decision: observed LAN OFF does not terminate brightness ownership. No production change is warranted for this interaction.** Existing LAN power handling independently sets/publishes On and clears active shows; it does not zero brightness or erase the remembered level. The Brightness getter explicitly returns remembered brightness while off. Thus false / 100 / 100 while the owner is active is consistent with the existing off/remembered semantics. An observed OFF is not an accepted local OFF/zero supersession and cannot be assumed to prove the origin or freshness of the held brightness-8 report. Ending ownership here would let that ambiguous report become command input again before the original accepted operation settles.

The subsequent local Hue/CT request uses positive brightness and already optimistically sets On=true; this behavior predates ownership. Making a LAN OFF veto that later local write would introduce power reconciliation or change color setter behavior. The old brightness completion only releases the held observation. Brightness 8 after completion is explicitly admitted by the limited contract, even with an appearance command outstanding; this change provides no post-completion settling protection.

There is an existing cache/publication distinction: after Hue/CT, the On getter is true but the last HAP On input/publication remains false until another update. These setters update cached On without publishing it, including on main before PR58. The replay asserts both values rather than claiming a synchronized Home UI or physical On confirmation. This is not introduced by ownership; changing it is outside this brightness-only investigation.

Two controls omit the subsequent appearance write: LAN OFF alone, and LAN OFF with brightness zero. In both, On remains false through original completion and later external dimming. OFF alone releases held brightness/remembered 8/8. OFF with zero releases 0/8 and publishes remembered Brightness=8, preserving the prior zero semantics. A later external 25 synchronizes normally while On stays false. No synthetic power command is sent by either control. Local HomeKit OFF/zero continues to cancel ownership and discard older held reports, as tested separately.

All four focused tests pass without changing `src`, the transport, suppression, mode selection or historical fixture assertions. They inspect cached On, brightness, remembered brightness, getters, outgoing arguments and all plugin publications at the boundaries above. General LAN power authority, HAP UI synchronization and physical packet ordering remain separate acceptance questions.

Follow-up validation: full `npm test` (including build) passes with **242 passing tests, the same five expected TODO failures, and zero unexpected failures**; lint passes with zero warnings. Focused replay/schema/PR57/brightness-power/ownership suites pass with **134 passing tests and the same five TODOs**. This includes all four new LAN OFF controls and PR57’s two passing contracts.
