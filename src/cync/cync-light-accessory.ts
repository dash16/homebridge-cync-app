// src/cync/cync-light-accessory.ts
import type { PlatformAccessory } from 'homebridge';
import type { CyncDevice, CyncDeviceMesh } from './config-client.js';
import type { CyncAccessoryContext, CyncAccessoryEnv } from './cync-accessory-helpers.js';
import {
	applyAccessoryInformationFromCyncDevice,
	hsvToRgb,
	miredToKelvin,
	resolveDeviceType,
} from './cync-accessory-helpers.js';
import { getCyncApkDeviceProfile } from './device-capabilities.js';
import {
	beginBrightnessOwnership, cancelBrightnessOwnership, finishBrightnessOwnership, requestedBrightness,
} from './brightness-ownership.js';

function clampNumber(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const POWER_ON_BRIGHTNESS_RESTORE_DELAY_MS = 500;
const ctMinMired = 153;
const ctMaxMired = 500;

async function restoreBrightnessAfterPowerOn(
	env: CyncAccessoryEnv,
	cyncMeta: NonNullable<CyncAccessoryContext['cync']>,
	deviceName: string,
	brightness: number,
	powerCommandId: number,
): Promise<void> {
	if (!cyncMeta.deviceId) {
		return;
	}

	const isCtMode =
		!cyncMeta.colorActive && typeof cyncMeta.colorTemperature === 'number';

	if (isCtMode) {
		const colorTemperature = cyncMeta.colorTemperature as number;

		env.log.debug(
			'Cync: Light On.set restoring CT brightness=%d mired=%d for %s (deviceId=%s)',
			brightness,
			colorTemperature,
			deviceName,
			cyncMeta.deviceId,
		);

		await env.tcpClient.setColorTemperature(
			cyncMeta.deviceId,
			{
				mired: colorTemperature,
				brightnessPct: brightness,
				ctMinMired,
				ctMaxMired,
				invertTone: true,
			},
			cyncMeta.deviceType,
		);
	} else {
		env.log.debug(
			'Cync: Light On.set restoring brightness=%d for %s (deviceId=%s)',
			brightness,
			deviceName,
			cyncMeta.deviceId,
		);

		await env.tcpClient.setBrightness(
			cyncMeta.deviceId,
			brightness,
			cyncMeta.deviceType,
			{
				colorActive: cyncMeta.colorActive,
				rgb: cyncMeta.rgb,
			},
		);
	}

	// A newer command (or an observed OFF) may arrive while transport is pending.
	if (cyncMeta.powerCommandId !== powerCommandId || cyncMeta.on !== true) {
		return;
	}
	cyncMeta.brightness = brightness;
	cyncMeta.lastNonZeroBrightness = brightness;
}

export function configureCyncLightAccessory(
	env: CyncAccessoryEnv,
	mesh: CyncDeviceMesh,
	device: CyncDevice,
	accessory: PlatformAccessory,
	deviceName: string,
	deviceId: string,
): void {
	// If this accessory used to be a switch, remove that service
	const existingSwitch = accessory.getService(env.api.hap.Service.Switch);
	if (existingSwitch) {
		env.log.info(
			'Cync: removing stale Switch service from %s (deviceId=%s) before configuring as Lightbulb',
			deviceName,
			deviceId,
		);
		accessory.removeService(existingSwitch);
	}

	const existingOutlet = accessory.getService(env.api.hap.Service.Outlet);
	if (existingOutlet) {
		accessory.removeService(existingOutlet);
	}

	const existingFan = accessory.getService(env.api.hap.Service.Fanv2);
	if (existingFan) {
		accessory.removeService(existingFan);
	}

	const service =
    accessory.getService(env.api.hap.Service.Lightbulb) ||
    accessory.addService(env.api.hap.Service.Lightbulb, deviceName);

	// Optionally update accessory category so UIs treat it as a light
	if (accessory.category !== env.api.hap.Categories.LIGHTBULB) {
		accessory.category = env.api.hap.Categories.LIGHTBULB;
	}

	// Populate Accessory Information from Cync metadata
	applyAccessoryInformationFromCyncDevice(env.api, accessory, device, deviceName, deviceId);

	// Ensure context is initialized
	const ctx = accessory.context as CyncAccessoryContext;
	ctx.cync = ctx.cync ?? {
		meshId: mesh.id,
		deviceId,
		productId: device.product_id,
		on: false,
	};
	// Persist deviceType in context so TcpClient can encode correctly for LAN packets.
	const resolvedDeviceType = resolveDeviceType(device);
	const apkProfile = getCyncApkDeviceProfile(resolvedDeviceType);

	if (typeof resolvedDeviceType === 'number' && Number.isFinite(resolvedDeviceType)) {
		ctx.cync.deviceType = resolvedDeviceType;
	} else {
		env.log.debug(
			'Cync: resolveDeviceType() returned %o for %s (deviceId=%s)',
			resolvedDeviceType,
			deviceName,
			deviceId,
		);
	}

	if (apkProfile) {
		ctx.cync.capabilities = {
			isLight: apkProfile.accessoryType === 'light',
			supportsBrightness: apkProfile.supportsBrightness,
			supportsColor: apkProfile.supportsColor,
			supportsCt: apkProfile.supportsCt,
			source: 'deviceType',
		};
	}

	// Remember mapping for LAN updates
	env.registerAccessoryForDevice(deviceId, accessory);
	env.markDeviceSeen(deviceId);
	env.startPollingDevice(deviceId);

	const Characteristic = env.api.hap.Characteristic;
	// A fixed window combines one HomeKit transaction without delaying continuous input indefinitely.
	let pendingWrite: {
		state: NonNullable<CyncAccessoryContext['cync']>;
		combined: boolean;
		explicitOn?: boolean;
		waiters: { resolve: () => void; reject: (error: unknown) => void }[];
	} | undefined;
	function queueLightWrite(kind: 'power' | 'brightness' | 'state'): Promise<void> {
		const state = { ...ctx.cync! };
		state.brightness = requestedBrightness(ctx.cync!) ?? state.brightness;
		const explicitOn = kind === 'power' ? state.on : kind === 'brightness' ? (state.brightness ?? 0) > 0 : undefined;
		return new Promise<void>((resolve, reject) => {
			if (pendingWrite) {
				pendingWrite.state = state;
				pendingWrite.combined ||= kind !== 'power';
				if (explicitOn !== undefined) {
					pendingWrite.explicitOn = explicitOn;
				}
				// CT/color must not undo an explicit OFF in this same batch's optimistic cache.
				if (pendingWrite.explicitOn === false) {
					ctx.cync!.on = false;
					ctx.cync!.brightness = 0;
				}
				pendingWrite.waiters.push({ resolve, reject });
				return;
			}
			pendingWrite = { state, combined: kind !== 'power', explicitOn, waiters: [{ resolve, reject }] };
			setTimeout(() => {
				const batch = pendingWrite!;
				pendingWrite = undefined;
				const send = async () => {
					const value = batch.state;
					const id = value.deviceId!;
					if (!batch.combined) {
						await env.tcpClient.setSwitchState(id, { on: value.on === true });
						return;
					}
					const brightness = batch.explicitOn === false ? 0 : value.brightness ?? 100;
					if (value.colorActive && value.rgb) {
						await env.tcpClient.setColor(id, value.rgb, brightness, value.deviceType);
					} else if (typeof value.colorTemperature === 'number') {
						await env.tcpClient.setColorTemperature(id, {
							mired: value.colorTemperature, brightnessPct: brightness, ctMinMired, ctMaxMired, invertTone: true,
						}, value.deviceType);
					} else {
						await env.tcpClient.setBrightness(id, brightness, value.deviceType,
							{ colorActive: value.colorActive, rgb: value.rgb });
					}
				};
				void send().then(() => batch.waiters.forEach(waiter => waiter.resolve()),
					error => batch.waiters.forEach(waiter => waiter.reject(error)));
			}, 50);
		});
	}

	function selectHueSaturationMode(cyncMeta: NonNullable<CyncAccessoryContext['cync']>): void {
		// Zero saturation requests the dedicated white LEDs when available.
		// Keep hue intact: a companion saturation write may still select color
		// before the fixed batching window closes.
		const supportsCt = apkProfile?.supportsCt ?? cyncMeta.capabilities?.supportsCt;
		if (cyncMeta.saturation === 0 && supportsCt) {
			cyncMeta.colorActive = false;
			const cached = cyncMeta.colorTemperature;
			cyncMeta.colorTemperature = typeof cached === 'number' && Number.isFinite(cached)
				? clampNumber(cached, ctMinMired, ctMaxMired) : 370;
		} else {
			cyncMeta.colorActive = true;
		}
	}

	let pendingPowerOnRestore: { brightness: number; commandId: number } | undefined;

	// ----- On/Off -----
	service
		.getCharacteristic(Characteristic.On)
		.onGet(() => {
			const currentOn = !!ctx.cync?.on;

			if (env.isDeviceProbablyOffline(deviceId)) {
				env.log.debug(
					'Cync: Light On.get offline-heuristic hit; applying unreachable-state policy with cached=%s for %s (deviceId=%s)',
					String(currentOn),
					deviceName,
					deviceId,
				);
				return env.resolveOfflineOnState(currentOn);
			}

			env.log.debug(
				'Cync: Light On.get -> %s for %s (deviceId=%s)',
				String(currentOn),
				deviceName,
				deviceId,
			);

			return currentOn;
		})
		.onSet(async (value) => {
			const cyncMeta = ctx.cync;

			if (!cyncMeta?.deviceId) {
				env.log.warn(
					'Cync: Light On.set called for %s but no cync.deviceId in context',
					deviceName,
				);
				return;
			}

			const on = value === true || value === 1;
			if (!on) {
				cancelBrightnessOwnership(cyncMeta);
			}

			env.log.info(
				'Cync: Light On.set -> %s for %s (deviceId=%s)',
				String(on),
				deviceName,
				cyncMeta.deviceId,
			);

			const restoreBrightness =
				typeof cyncMeta.lastNonZeroBrightness === 'number'
					? cyncMeta.lastNonZeroBrightness
					: typeof cyncMeta.brightness === 'number'
						? cyncMeta.brightness
						: undefined;
			if (typeof restoreBrightness === 'number' && restoreBrightness > 0) {
				cyncMeta.lastNonZeroBrightness = restoreBrightness;
			}

			// Optimistic local cache; LAN update will confirm
			cyncMeta.on = on;
			// A companion CT/color write must not inherit the OFF cache's zero.
			// A subsequent explicit Brightness=0 still takes precedence.
			if (on && (cyncMeta.brightness ?? 0) <= 0) {
				cyncMeta.brightness = typeof restoreBrightness === 'number' && restoreBrightness > 0
					? clampNumber(restoreBrightness, 1, 100) : 100;
			}
			cyncMeta.powerCommandId = (cyncMeta.powerCommandId ?? 0) + 1;
			const powerCommandId = cyncMeta.powerCommandId;
			pendingPowerOnRestore =
				on &&
				(apkProfile?.supportsBrightness ?? true) &&
				typeof restoreBrightness === 'number' &&
				restoreBrightness > 0 &&
				restoreBrightness < 100
					? { brightness: restoreBrightness, commandId: powerCommandId }
					: undefined;

			try {
				await queueLightWrite('power');
				if (!on) {
					env.clearActiveShowsForDevice?.(cyncMeta.deviceId);
				}

				if (
					on &&
					typeof restoreBrightness === 'number' &&
					restoreBrightness > 0 &&
					restoreBrightness < 100
				) {
					await delay(POWER_ON_BRIGHTNESS_RESTORE_DELAY_MS);
					if (
						pendingPowerOnRestore?.commandId === powerCommandId &&
						cyncMeta.powerCommandId === powerCommandId &&
						cyncMeta.on === true
					) {
						await restoreBrightnessAfterPowerOn(
							env,
							cyncMeta,
							deviceName,
							restoreBrightness,
							powerCommandId,
						);
					}
					if (pendingPowerOnRestore?.commandId === powerCommandId) {
						pendingPowerOnRestore = undefined;
					}
				}

				env.markDeviceSeen(cyncMeta.deviceId);
			} catch (err) {
				if (pendingPowerOnRestore?.commandId === powerCommandId) {
					pendingPowerOnRestore = undefined;
				}
				env.log.warn(
					'Cync: Light On.set failed for %s (deviceId=%s): %s',
					deviceName,
					cyncMeta.deviceId,
					(err as Error).message ?? String(err),
				);

				throw new env.api.hap.HapStatusError(
					env.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
				);
			}
		});

	// ----- Brightness (dimming via LAN combo_control / CT control) -----
	service
		.getCharacteristic(Characteristic.Brightness)
		.onGet(() => {
			const current = ctx.cync?.brightness;
			const lastNonZero = ctx.cync?.lastNonZeroBrightness;
			let cachedBrightness = (ctx.cync?.on ?? false) ? 100 : 0;

			if (ctx.cync?.on === false && typeof lastNonZero === 'number') {
				cachedBrightness = lastNonZero;
			} else if (typeof current === 'number') {
				cachedBrightness = current;
			}

			if (env.isDeviceProbablyOffline(deviceId)) {
				env.log.debug(
					'Cync: Light Brightness.get offline-heuristic hit; returning cached=%d for %s (deviceId=%s)',
					cachedBrightness,
					deviceName,
					deviceId,
				);
				return cachedBrightness;
			}

			return cachedBrightness;
		})
		.onSet(async (value) => {
			const cyncMeta = ctx.cync;

			if (!cyncMeta?.deviceId) {
				env.log.warn(
					'Cync: Light Brightness.set called for %s but no cync.deviceId in context',
					deviceName,
				);
				return;
			}

			const brightness = Math.max(0, Math.min(100, Number(value)));

			if (!Number.isFinite(brightness)) {
				env.log.warn(
					'Cync: Light Brightness.set received invalid value=%o for %s (deviceId=%s)',
					value,
					deviceName,
					cyncMeta.deviceId,
				);
				return;
			}

			if (
				brightness === 100 &&
				pendingPowerOnRestore &&
				pendingPowerOnRestore.brightness < 100
			) {
				env.log.debug(
					'Cync: Light Brightness.set suppressing companion 100%% while restoring %d for %s (deviceId=%s)',
					pendingPowerOnRestore.brightness,
					deviceName,
					cyncMeta.deviceId,
				);
				service.updateCharacteristic(
					Characteristic.Brightness,
					pendingPowerOnRestore.brightness,
				);
				return;
			}

			pendingPowerOnRestore = undefined;
			if (brightness === 0) {
				cancelBrightnessOwnership(cyncMeta);
			}
			const ownership = brightness > 0 ? beginBrightnessOwnership(cyncMeta, brightness, observed => {
				if (service.testCharacteristic(Characteristic.Brightness)) {
					try {
						service.updateCharacteristic(Characteristic.Brightness, observed);
					} catch {
						env.log.warn('Cync: Held brightness observation could not be published for %s', deviceName);
					}
				}
			}) : undefined;

			// Optimistic cache
			cyncMeta.brightness = brightness;
			cyncMeta.on = brightness > 0;
			if (brightness > 0) {
				cyncMeta.lastNonZeroBrightness = brightness;
			}
			cyncMeta.powerCommandId = (cyncMeta.powerCommandId ?? 0) + 1;

			env.log.info(
				'Cync: Light Brightness.set -> %d for %s (deviceId=%s)',
				brightness,
				deviceName,
				cyncMeta.deviceId,
			);

			try {
				const isCtMode =
					!cyncMeta.colorActive && typeof cyncMeta.colorTemperature === 'number';

				if (isCtMode) {
					env.log.debug(
						'Cync: Brightness.set preserving CT mode (mired=%d brightness=%d)',
						cyncMeta.colorTemperature,
						brightness,
					);

					const colorTemperature = cyncMeta.colorTemperature;

					if (typeof colorTemperature !== 'number') {
						env.log.warn(
							'Cync: Brightness.set CT mode for %s but no cached color temperature is available',
							deviceName,
						);
						return;
					}


					await queueLightWrite('brightness');
				} else {
					env.log.debug(
						'Cync: Brightness.set preserving RGB state (colorActive=%s rgb=%o)',
						String(!!cyncMeta.colorActive),
						cyncMeta.rgb,
					);

					await queueLightWrite('brightness');
				}

				env.markDeviceSeen(cyncMeta.deviceId);
			} catch (err) {
				env.log.warn(
					'Cync: Light Brightness.set failed for %s (deviceId=%s): %s',
					deviceName,
					cyncMeta.deviceId,
					(err as Error).message ?? String(err),
				);

				throw new env.api.hap.HapStatusError(
					env.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
				);
			} finally {
				finishBrightnessOwnership(cyncMeta, ownership);
			}
		});
	// ----- Hue -----
	service
		.getCharacteristic(Characteristic.Hue)
		.onGet(() => {
			const hue = typeof ctx.cync?.hue === 'number' ? ctx.cync.hue : 0;

			if (env.isDeviceProbablyOffline(deviceId)) {
				env.log.debug(
					'Cync: Light Hue.get offline-heuristic hit; returning cached=%d for %s (deviceId=%s)',
					hue,
					deviceName,
					deviceId,
				);
			}

			return hue;
		})
		.onSet(async (value) => {
			const cyncMeta = ctx.cync;

			if (!cyncMeta?.deviceId) {
				env.log.warn(
					'Cync: Light Hue.set called for %s but no cync.deviceId in context',
					deviceName,
				);
				return;
			}

			const hue = Math.max(0, Math.min(360, Number(value)));
			if (!Number.isFinite(hue)) {
				env.log.warn(
					'Cync: Light Hue.set received invalid value=%o for %s (deviceId=%s)',
					value,
					deviceName,
					cyncMeta.deviceId,
				);
				return;
			}

			// Use cached saturation/brightness if available, otherwise sane defaults
			const saturation =
        typeof cyncMeta.saturation === 'number' ? cyncMeta.saturation : 100;

			const brightness = requestedBrightness(cyncMeta) ??
				(typeof cyncMeta.brightness === 'number' ? cyncMeta.brightness : 100);

			const rgb = hsvToRgb(hue, saturation, brightness);

			// Optimistic cache
			cyncMeta.hue = hue;
			cyncMeta.saturation = saturation;
			cyncMeta.rgb = rgb;
			selectHueSaturationMode(cyncMeta);
			cyncMeta.on = brightness > 0;
			cyncMeta.brightness = brightness;
			if (brightness > 0) {
				cyncMeta.lastNonZeroBrightness = brightness;
			}
			cyncMeta.powerCommandId = (cyncMeta.powerCommandId ?? 0) + 1;

			env.log.info(
				'Cync: Light Hue.set -> %d for %s (deviceId=%s) -> rgb=(%d,%d,%d) brightness=%d',
				hue,
				deviceName,
				cyncMeta.deviceId,
				rgb.r,
				rgb.g,
				rgb.b,
				brightness,
			);

			try {
				await queueLightWrite('state');
				env.markDeviceSeen(cyncMeta.deviceId);
			} catch (err) {
				env.log.warn(
					'Cync: Light Hue.set failed for %s (deviceId=%s): %s',
					deviceName,
					cyncMeta.deviceId,
					(err as Error).message ?? String(err),
				);

				throw new env.api.hap.HapStatusError(
					env.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
				);
			}
		});

	// ----- Color Temperature (tunable white via LAN tone byte) -----
	// HomeKit uses mireds. Typical tunable-white range is ~153–500 mired (~6500K–2000K).

	service
		.getCharacteristic(Characteristic.ColorTemperature)
		.setProps({
			minValue: ctMinMired,
			maxValue: ctMaxMired,
			minStep: 1,
		})
		.onGet(() => {
			const cached = ctx.cync?.colorTemperature;

			// Default: warm-ish white (≈2700K)
			const value = typeof cached === 'number' ? cached : 370;

			if (env.isDeviceProbablyOffline(deviceId)) {
				env.log.debug(
					'Cync: Light ColorTemperature.get offline-heuristic hit; returning cached=%d for %s (deviceId=%s)',
					value,
					deviceName,
					deviceId,
				);
			}

			return value;
		})
		.onSet(async (value) => {
			const cyncMeta = ctx.cync;

			if (!cyncMeta?.deviceId) {
				env.log.warn(
					'Cync: Light ColorTemperature.set called for %s but no cync.deviceId in context',
					deviceName,
				);
				return;
			}

			const mired = clampNumber(Number(value), ctMinMired, ctMaxMired);
			if (!Number.isFinite(mired)) {
				env.log.warn(
					'Cync: Light ColorTemperature.set received invalid value=%o for %s (deviceId=%s)',
					value,
					deviceName,
					cyncMeta.deviceId,
				);
				return;
			}

			const kelvin = miredToKelvin(mired);

			// Treat CT as "white mode" (not RGB color mode)
			cyncMeta.colorTemperature = mired;
			cyncMeta.colorActive = false;
			cyncMeta.hue = 0;
			cyncMeta.saturation = 0;
			cyncMeta.rgb = { r: 255, g: 255, b: 255 };

			const brightness = requestedBrightness(cyncMeta) ??
				(typeof cyncMeta.brightness === 'number' ? cyncMeta.brightness : 100);

			cyncMeta.on = brightness > 0;
			cyncMeta.brightness = brightness;
			if (brightness > 0) {
				cyncMeta.lastNonZeroBrightness = brightness;
			}
			cyncMeta.powerCommandId = (cyncMeta.powerCommandId ?? 0) + 1;

			env.log.info(
				'Cync: Light ColorTemperature.set -> %d mired (~%dK) for %s (deviceId=%s) brightness=%d',
				mired,
				kelvin,
				deviceName,
				cyncMeta.deviceId,
				brightness,
			);

			try {
				await queueLightWrite('state');

				env.markDeviceSeen(cyncMeta.deviceId);
			} catch (err) {
				env.log.warn(
					'Cync: Light ColorTemperature.set failed for %s (deviceId=%s): %s',
					deviceName,
					cyncMeta.deviceId,
					(err as Error).message ?? String(err),
				);

				throw new env.api.hap.HapStatusError(
					env.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
				);
			}
		});

	// ----- Saturation -----
	service
		.getCharacteristic(Characteristic.Saturation)
		.onGet(() => {
			const sat = typeof ctx.cync?.saturation === 'number' ? ctx.cync.saturation : 100;

			if (env.isDeviceProbablyOffline(deviceId)) {
				env.log.debug(
					'Cync: Light Saturation.get offline-heuristic hit; returning cached=%d for %s (deviceId=%s)',
					sat,
					deviceName,
					deviceId,
				);
			}

			return sat;
		})
		.onSet(async (value) => {
			const cyncMeta = ctx.cync;

			if (!cyncMeta?.deviceId) {
				env.log.warn(
					'Cync: Light Saturation.set called for %s but no cync.deviceId in context',
					deviceName,
				);
				return;
			}

			const saturation = Math.max(0, Math.min(100, Number(value)));
			if (!Number.isFinite(saturation)) {
				env.log.warn(
					'Cync: Light Saturation.set received invalid value=%o for %s (deviceId=%s)',
					value,
					deviceName,
					cyncMeta.deviceId,
				);
				return;
			}

			const hue = typeof cyncMeta.hue === 'number' ? cyncMeta.hue : 0;

			const brightness = requestedBrightness(cyncMeta) ??
				(typeof cyncMeta.brightness === 'number' ? cyncMeta.brightness : 100);

			const rgb = hsvToRgb(hue, saturation, brightness);

			// Optimistic cache
			cyncMeta.hue = hue;
			cyncMeta.saturation = saturation;
			cyncMeta.rgb = rgb;
			selectHueSaturationMode(cyncMeta);
			cyncMeta.on = brightness > 0;
			cyncMeta.brightness = brightness;
			if (brightness > 0) {
				cyncMeta.lastNonZeroBrightness = brightness;
			}
			cyncMeta.powerCommandId = (cyncMeta.powerCommandId ?? 0) + 1;

			env.log.info(
				'Cync: Light Saturation.set -> %d for %s (deviceId=%s) -> rgb=(%d,%d,%d) brightness=%d',
				saturation,
				deviceName,
				cyncMeta.deviceId,
				rgb.r,
				rgb.g,
				rgb.b,
				brightness,
			);

			try {
				await queueLightWrite('state');
				env.markDeviceSeen(cyncMeta.deviceId);
			} catch (err) {
				env.log.warn(
					'Cync: Light Saturation.set failed for %s (deviceId=%s): %s',
					deviceName,
					cyncMeta.deviceId,
					(err as Error).message ?? String(err),
				);

				throw new env.api.hap.HapStatusError(
					env.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
				);
			}
		});

	// Remove optional HomeKit controls that the APK table says this device cannot handle.
	// Unknown future device types retain the legacy behavior until cloud/LAN data
	// can promote their capabilities.
	if (apkProfile && !apkProfile.supportsBrightness && service.testCharacteristic(Characteristic.Brightness)) {
		service.removeCharacteristic(service.getCharacteristic(Characteristic.Brightness));
	}
	if (apkProfile && !apkProfile.supportsColor) {
		if (service.testCharacteristic(Characteristic.Hue)) {
			service.removeCharacteristic(service.getCharacteristic(Characteristic.Hue));
		}
		if (service.testCharacteristic(Characteristic.Saturation)) {
			service.removeCharacteristic(service.getCharacteristic(Characteristic.Saturation));
		}
	}
	if (apkProfile && !apkProfile.supportsCt && service.testCharacteristic(Characteristic.ColorTemperature)) {
		service.removeCharacteristic(service.getCharacteristic(Characteristic.ColorTemperature));
	}
}
