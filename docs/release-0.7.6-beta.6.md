# 0.7.6-beta.6 — Account switching

This beta fixes account switching and settings discovery, partially addressing [#46](https://github.com/dash16/homebridge-cync-app/issues/46).

## Upgrade: one fresh sign-in required for older sessions

Older saved sessions have no account email metadata. After upgrading from beta.5 or earlier, request a fresh verification code in plugin settings, enter it, click **Save**, and restart the Cync child bridge. This verifies which account owns the saved credentials. No token-file deletion is required. Subsequent restarts with the same account retain the verified session.

## Changes

- Bind new saved sessions to the email used for successful authentication. Changing the configured account starts sign-in instead of restoring the previous account's credentials. Failed sign-in does not fall back to the old account.
- Reject cross-account session adoption during refresh and prevent a late sign-in result from overwriting a concurrent sign-out or another saved session.
- Check account identity before settings discovery and discard results when the account changes during a request.
- Preserve per-device show selections on Sign Out. Reset prior-account cached state while preserving shared-device accessory identities when Cync returns the same home and device IDs.
- Clarify verification-code, save, and restart instructions, and keep sensitive 2FA response contents out of logs.
- Document the reported official-app connectivity conflict and optional invited-account mitigation. The underlying Xlink/session cause remains under investigation; this beta does not claim to resolve it. #46 remains open. #47's white-swatch behavior is deferred.
- Retain beta.5's `renew_all: true` token refresh request and the previous authentication diagnostics. Long-term session renewal still requires live observation.

## Install and verify

Select **0.7.6-beta.6** in the Homebridge UI plugin version selector, or install explicitly:

```sh
npm install -g homebridge-cync-app@0.7.6-beta.6
```

Restart Homebridge to load both the plugin and settings server, complete the fresh sign-in described above, then restart the child bridge. Check device control and show selections, restart again to verify session retention, and test switching accounts if applicable. See the [physical acceptance plan](https://github.com/dash16/homebridge-cync-app/blob/main/docs/issue-46-account-switching.md).

## Validation

All 98 automated tests, lint, and the TypeScript build pass. Automated tests use mocked cloud responses and temporary credential stores. Live hardware acceptance and extended renewal observation remain outstanding. Stable remains **0.7.5**.
