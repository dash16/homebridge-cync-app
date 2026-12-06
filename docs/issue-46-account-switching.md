# Issue #46: account switching

This change partially addresses [#46](https://github.com/dash16/homebridge-cync-app/issues/46). Investigation of the reported Xlink concurrent-session conflict remains separate. No Xlink packets, identifiers, heartbeat timings, reconnect policies, or token refresh deadlines are changed.

## Decisions and migration

- New full authentication records `accountEmail` with the returned user ID and credentials. Email comparison trims surrounding whitespace and ignores case. Plus-address aliases remain distinct.
- Runtime restore, scheduled refresh adoption, and settings UI discovery check the binding. A different configured email starts the existing verification-code flow instead of using the saved session. Failed sign-in does not fall back to the old account.
- Legacy token files have no reliable email ownership metadata. The selected migration requires one fresh sign-in, including unchanged installations. This is an intentional compatibility exception: silently binding a legacy session to the configured email could bless the wrong account if the email was already changed. Existing bound sessions for the same account continue without reauthentication.
- Legacy and mismatched files remain on disk until successful authentication replaces them. They are not used for runtime restore or UI discovery. Sign Out removes the file without requiring manual deletion.
- Authentication commits compare the saved session under the existing storage lock, preventing late sign-in results from overwriting a concurrent sign-out or another saved session. Cross-process refresh adoption rejects a different user ID or account binding.
- Changing accounts requires saving settings and restarting the child bridge. This is not live account switching. Account resets clear client discovery/topology state and stop an active transport. Settings discovery uses a separate ConfigClient per request and discards results if the saved account changes during discovery.
- Cached accessory contexts discard prior-account appearance state when discovery runs under another user ID. UUID generation continues to use home/device IDs, preserving identity for shared devices when those IDs remain stable. Devices absent from discovery retain the existing unavailable-accessory guards. Per-device show settings survive Sign Out.
- The password reauthentication diagnostic also writes the authenticated email when it successfully verifies and replaces a session, so it does not produce an unbound session.

## Proposed physical acceptance tests

Use a child bridge and two accounts: owner A and invited user B. Include a shared bulb, an A-only device if possible, and a device with configured show selections. Record accessory UUIDs and room assignments before testing; do not publish credential files or unredacted logs.

1. Upgrade an installation with a legacy token file. Confirm the UI explains the required sign-in, does not list devices using that session, and startup requests fresh authentication. Authenticate as A, save, restart, and confirm discovery succeeds. Restart again: no additional verification code should be required.
2. Change the configured email directly to B, including via JSON configuration. Confirm startup reports an account change and does not restore or refresh A's credentials. Complete B's verification-code flow, save, and restart.
3. Confirm shared devices retain accessory UUIDs, HomeKit room assignments, and show selections. Confirm A-only devices remain unavailable and do not control devices from B's account. Refresh the device list in settings and confirm it contains only devices visible to B.
4. Switch back to A through Sign Out. Confirm show selections remain saved, account fields unlock, and a fresh A sign-in restores access without duplicate shared accessories.
5. Repeat a switch with an incorrect password or verification code. Confirm the previous account's devices do not become operational as a fallback. Correct credentials, request a fresh code, save, and restart; confirm recovery.
6. Restart with unchanged credentials and with case/whitespace-only email differences. Confirm the bound session restores without an unnecessary sign-in.
7. Exercise token renewal using the existing diagnostic and confirm the email binding survives rotation. If using the password reauthentication diagnostic, confirm its replacement remains bound and a subsequent runtime restart succeeds.
8. Separately observe whether the optional invited account helps the official app stay connected and pair devices. Record the observation as mitigation evidence only; it does not establish the cause of session invalidation or close #46.

Automated tests cover account matching, switching back, legacy rejection, failed sign-in and recovery, topology isolation, cached context reset, shared UUID stability, UI account checks and configuration preservation, refresh races, and safe 2FA error reporting. Run `npm test`, `npm run lint`, and `npm run build` before release.
