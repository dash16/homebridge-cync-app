# homebridge-cync-app
<p align="center">
  <img src="homebridge-ui/public/icon.png" width="256" alt="Cync App">
</p>

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)
![platform](https://img.shields.io/badge/type-platform-lightgrey)
[![npm](https://img.shields.io/npm/v/homebridge-cync-app.svg)](https://www.npmjs.com/package/homebridge-cync-app)
[![npm downloads](https://img.shields.io/npm/dm/homebridge-cync-app.svg)](https://www.npmjs.com/package/homebridge-cync-app)
![node-lts](https://img.shields.io/badge/node%20LTS-20%7C22%7C24-6aa84f)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

[![issues](https://img.shields.io/github/issues/dash16/homebridge-cync-app.svg)](https://github.com/dash16/homebridge-cync-app/issues)
![last commit](https://img.shields.io/github/last-commit/dash16/homebridge-cync-app.svg)
![typescript](https://img.shields.io/badge/language-typescript-3178c6)

Homebridge plugin for integrating GE Cync devices with Apple HomeKit.

This plugin connects to your Cync account, discovers supported devices automatically, and exposes them to HomeKit through Homebridge. Commands and state updates use a TLS connection to Cync cloud services, which relay device/mesh traffic; the plugin requires internet access.

## Authentication diagnostics beta

`0.7.6-beta.4` adds sanitized rejected-login messages to the one-shot password-reauthentication diagnostic alongside opt-in refresh-response inspection and retains automatic persistent authentication history for investigating recurring sign-in failures. Stable remains `0.7.5`. See [beta installation and diagnostic instructions](docs/release-0.7.6-beta.4.md), including the Synology Homebridge package shared-folder location. This beta also stops retrying rejected 2FA codes; the original intermittent refresh rejection remains under investigation.

## What's new in 0.7.5

- Combine nearby light power, brightness, and color/temperature changes into one command per light, reducing redundant scene traffic.
- Improve brightness restoration when turning lights on and decode escaped mesh status responses correctly.
- Refresh Cync access tokens automatically at 85% of their returned lifetime, with a schedule that survives restarts and retries temporary failures.
- Report cached accessories as unavailable while startup authentication is incomplete, and restore the unreachable-accessory controls in plugin settings.

Upgrade through Homebridge UI or run `npm install -g homebridge-cync-app@0.7.5`, then restart Homebridge to load both the plugin and its settings server. Existing valid sessions are retained; a fresh sign-in is only needed if Cync rejects the stored refresh token.

Known limitation: certain purple color commands near 49–50% brightness did not take effect during local testing. The cause remains unconfirmed; 0.7.5 does not resolve this issue.

See the [release notes](docs/release-0.7.5.md) for details and validation limits. The [beta development notes](docs/issue-41-rebuild.md) are retained as historical context.


---

## Features

- HomeKit support for GE Cync devices
- Automatic device discovery
- Support for lights, dimmers, switches, outlets, and light strips
	- Brightness support
	- Color temperature support
	- RGB color support where available
	- RGBIC Light Show support for compatible devices
	- RGBIC Music Show support for compatible devices
	- Optional HomeKit accessories for supported built-in shows
- Cloud-relayed device control and state updates
- Child bridge compatible
- Homebridge UI configuration support
- Debug logging support for troubleshooting

---

## Supported Devices

The plugin supports most common Cync lighting and power devices that are discovered through your Cync account, including:

- White bulbs
- Tunable white bulbs
- Full-color bulbs
- Dynamic RGBIC light strips
- Smart plugs and outlets
- Smart switches
- Smart dimmers
- Fan switches

New device types can often be supported quickly once identified.

If a device appears incorrectly in HomeKit or is missing functionality, please open an issue with:
- The device type
- A screenshot or product link from the Cync app
- Debug logs

---

## Requirements

- Node.js 20 or newer
- Homebridge v1.8.0 or newer
- A GE Cync account
- At least one compatible Cync device available in the Cync app

---

## Installation

Install through the Homebridge UI or manually with npm:

```bash
npm install -g homebridge-cync-app
```

After installation:

1. Open the Homebridge UI
2. Add and configure the plugin
3. Enter your Cync account email
4. Complete the login flow using the one-time verification code sent by Cync
5. Restart Homebridge

Devices should appear automatically after startup.

### Session renewal

Tokens are stored locally. When Cync returns an access-token lifetime, the plugin schedules renewal at 85% of that lifetime—about six days for a seven-day token. Each successful renewal saves the replacement credentials and next refresh time. Restarts retain the schedule and refresh immediately if it is overdue. Older token files use their modification time as an approximate issuance time until the next successful renewal.

Temporary startup failures retry after 30 seconds. Temporary scheduled-refresh failures use exponential backoff from 30 seconds to 30 minutes, preserving stored credentials. Token-file read/parse errors also remain retryable. Sign-out waits for an in-flight refresh before removing its saved result.

The startup log reports `next token refresh scheduled for ...` in UTC. If Cync explicitly rejects a refresh token, sign out in plugin settings, request a fresh verification code, save the updated credentials/code, and restart Homebridge. Automatic renewal cannot prevent server-side session revocation.

### Switching accounts and older saved sessions

Saved credentials are associated with the email used for successful sign-in (compared without surrounding whitespace or letter case; aliases remain distinct). Changing the configured email prevents the old session from being restored or refreshed. Authenticate with the new account using a fresh verification code, save, and restart the child bridge. The plugin does not fall back to the previous account if sign-in fails.

**Upgrade exception:** older token files have no account email metadata. Their ownership cannot be reliably matched to your configured email, so they require one fresh sign-in even if you have not changed accounts. The old file is preserved until authentication succeeds, but is not used for runtime access or UI discovery. This deliberately favors verified account ownership over uninterrupted legacy sessions. Sessions already bound to an unchanged account continue without reauthentication.

### Cync app connectivity and optional separate account

[Issue #46](https://github.com/dash16/homebridge-cync-app/issues/46) reports repeated Cync app cloud logouts and failed device pairing while the plugin uses the same account. The reporter observed that stopping the plugin or signing it in with a separate invited account avoided the conflict. Controlled diagnostic trials now strongly support resource-sensitive session exclusivity. SDK-compatible login with distinct persistent resources allowed concurrent diagnostic sessions and official-app physical operations. The prepared plugin mitigation still requires [actual Homebridge acceptance](docs/issue-46-production-acceptance.md); diagnostic results do not establish production control or state synchronization. See the [evidence and limits](docs/issue-46-p8-closeout.md) and [identity lifecycle](docs/issue-46-mitigation-design.md). Token renewal alone does not resolve this conflict.

A separate account is optional. If you encounter these symptoms, you can stop the child bridge before pairing devices, or try a dedicated Cync account for Homebridge:

1. Create another Cync account using an email address where you can receive verification codes.
2. Stop the plugin's child bridge. From the owner account in the Cync app, invite the new account to the home (Settings > Users), then accept the invitation using the new account.
3. Open the plugin settings and click **Sign Out**. Enter the invited account's email and password, request a fresh verification code, and enter it.
4. Click **Save**, then restart the child bridge to authenticate and discover devices using the new account. Keep access to that account's email for future verification codes.

Do not reuse the previous account's verification code. You do not need to delete token files manually. Devices accessible through both accounts retain their accessory identities when Cync returns the same home and device IDs; device-specific show selections are retained. Devices unavailable to the new account remain unavailable in HomeKit.

### Shows by Device

After signing in, the plugin configuration dynamically lists every show-compatible Cync device. Expand a device to choose the built-in Light Shows, Music Shows, saved Custom Shows, and saved Segment scenes that should appear as HomeKit switches for that device.

Show selections are stored by Cync device ID, so renaming a device does not reset its configuration. Existing global show settings are migrated to per-device selections the next time the plugin configuration UI is opened and saved.

---

## Device Notes

### Color and Color Temperature

Some Cync devices expose both RGB color and color temperature controls. HomeKit may present these differently depending on the accessory category and Home app behavior.

Cync white presets are exposed to HomeKit as color temperature values, not as RGB colors. The Cync app presents presets such as **Cool White**, **Daylight**, **Sunlight**, **Natural White**, **Early Morning**, **Sunrise**, **Warm White**, **Sunset**, and **Candle Light** as a discrete ladder. Some of the warmer presets may be below the initially visible portion of Cync's selector and require scrolling. HomeKit represents the same idea as a continuous color-temperature slider using mired values, where lower mired values are cooler and higher mired values are warmer.

Because of that, the Home app may not visually match the Cync preset list one-for-one. For example, **Natural White** may appear near the center of HomeKit's temperature gradient, while **Cool White** and **Candle Light** should appear near the cool and warm ends respectively. This is expected: HomeKit is showing the calibrated temperature position, while the Cync app is showing named presets.

The Home app's **Swatch** tab can look visually similar to Cync's white presets, but swatches are RGB color selections. Choosing a swatch may put the device into RGB color mode instead of tunable-white color-temperature mode. For best white-temperature behavior, use the Temperature control in HomeKit or the white preset list in the Cync app.

If a Cync white preset maps to an unexpected HomeKit position, enable debug logging and include the relevant `compact state 0x43` or `mesh state record` lines when opening an issue. These lines include the Cync tone byte and the HomeKit mired value used by the plugin.

### Outlets and Switches

Certain Cync device types are exposed as outlets instead of generic switches to improve HomeKit behavior and Siri integration.

### Device Communication

Commands and device-state updates use Cync’s mesh protocol over a TLS connection to Cync cloud services. Internet access is required; “LAN” labels in debug logs describe the protocol and do not imply offline local control.

### Unreachable Accessories

Smart bulbs cannot report an OFF state when a wall switch removes their power. By default, an accessory that has not reported state for ten minutes is therefore shown as **No Response** instead of continuing to display a stale ON state. This allows two scheduled five-minute mesh refresh opportunities before a quiet accessory is considered unreachable.

During startup, cached controls report communication failure until authentication and accessory initialization complete. The timeout policy below applies after those controls have been initialized.

This behavior can be adjusted in the plugin settings:

- **Show No Response** (default): preserve the last confirmed state but report the accessory as unavailable.
- **Assume Off**: provisionally return OFF after the unreachable timeout. This is useful when physical switches commonly remove power, but it may show false OFF states during network outages.
- **Keep Cached State**: retain the last confirmed state, matching the plugin's previous behavior.

In the plugin settings, use **Unreachable Accessories** to choose the state policy and timeout, then Save and restart the child bridge. The timeout is configurable from 30 to 3600 seconds and does not change the five-minute polling interval. When connectivity returns, a confirmed device update always replaces the provisional or cached state.

---

## Troubleshooting

### Device not responding

1. Confirm the device still responds in the official Cync app
2. Restart Homebridge
3. Enable debug logging
4. Check Homebridge logs for TCP or authentication errors
5. Power cycle the affected device if needed

### Missing devices

If a device is not discovered:

1. Verify it appears in the Cync app
2. Restart Homebridge
3. Enable debug logging
4. Open an issue with:
   - Device type
   - Product screenshot or link
   - Relevant logs


### Authentication Issues

If the **Request Verification Code** button appears unresponsive, verify that content blockers, privacy extensions, or similar browser protections are not blocking requests from the Homebridge UI.

Some users have reported that Safari's built-in content blocking features can prevent authentication actions from completing. If the button does not appear to do anything:

1. Temporarily disable content blockers for the Homebridge UI
2. Refresh the page
3. Request a new verification code again

If problems persist, try a different browser and review the browser developer console for errors.

## Contributing

Issues and pull requests are welcome.

Maintainers: see [Publishing to npm](docs/publishing.md) for release validation, Trusted Publishing setup, and fallback instructions.

When reporting bugs, please include:
- Homebridge version
- Node.js version
- Device type(s)
- Relevant logs
- Steps to reproduce

---

## Credits

This project builds on community research and prior work surrounding the GE Cync ecosystem.

Special thanks to:

- [Homebridge](https://homebridge.io)
- [nikshriv/cync_lights](https://github.com/nikshriv/cync_lights) for extensive device support research and protocol implementation reference work
- Community members who provided device access, logs, testing, and protocol captures

---

## Disclaimer

This project is not affiliated with or endorsed by GE Lighting or Savant.

HomeKit is a trademark of Apple Inc.
