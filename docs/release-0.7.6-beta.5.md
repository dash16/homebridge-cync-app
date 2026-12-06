# 0.7.6-beta.5 — Renew both authentication tokens

Token refresh now sends `{"refresh_token":"…","renew_all":true}` to `/v2/user/token/refresh`, matching the official Android Cync 6.20.0 app. The existing token store saves returned access and refresh tokens together before further cloud requests.

The request flag is confirmed by the APK's `HttpController` refresh method and `RefreshTokenRequest` serializer. Whether this extends refresh-token lifetime sufficiently to prevent recurring 2FA still requires live testing.

## Install and test

Install the local `homebridge-cync-app-0.7.6-beta.5.tgz` through Homebridge UI and restart the Cync child bridge. If the previous refresh token has already been rejected, sign in with a fresh verification code first; this change cannot recover a rejected credential.

To verify immediate renewal, stop the Cync child bridge, close plugin settings, and stop other diagnostics. Run as the Homebridge service user:

```sh
cd /volume1/homebridge/node_modules/homebridge-cync-app
node tools/token-refresh/check.mjs --storage /volume1/homebridge --inspect-response --count 2
```

This performs two live refreshes and saves replacement credentials. Share the sanitized output. Restart the child bridge afterward, including after failure. Do not restore an older token file, because its refresh token may have been rotated.

A passing diagnostic establishes immediate refresh and persistence only. Leave the bridge running through subsequent scheduled renewals to evaluate whether repeated 2FA is resolved.

## Validation

Build, lint, and all 78 mocked tests pass. The existing rotation test now checks the complete request body, including `renew_all: true`, on both exchanges and verifies persistence and cloud access. No live authentication was performed.
