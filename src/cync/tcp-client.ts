// src/cync/tcp-client.ts

import { CyncCloudConfig, CyncLogger } from './config-client.js';
import net from 'net';
import tls from 'tls';

const defaultLogger: CyncLogger = {
	debug: (...args: unknown[]) => console.debug('[cync-tcp]', ...args),
	info: (...args: unknown[]) => console.info('[cync-tcp]', ...args),
	warn: (...args: unknown[]) => console.warn('[cync-tcp]', ...args),
	error: (...args: unknown[]) => console.error('[cync-tcp]', ...args),
};

export type DeviceUpdateCallback = (payload: unknown) => void;
export type RawFrameListener = (frame: Buffer) => void;

type TransportMode = 'tls_strict' | 'tls_relaxed' | 'tcp';

const POST_COMMAND_MESH_REFRESH_DELAY_MS = 750;
const POWER_STATE_CONFIRM_TIMEOUT_MS = 10_000;
const MESH_STATE_RESPONSE_TIMEOUT_MS = 3_000;
const MESH_STATE_FAILURES_BEFORE_RECONNECT = 3;
const POST_LOGIN_SETTLE_DELAY_MS = 1_500;
const RECONNECT_STABLE_WINDOW_MS = 30_000;
const CTC_MIN_MIRED = 153;
const CTC_MAX_MIRED = 500;
const CYNC_CT_WARM_TONE = 1;
const CYNC_CT_COOL_TONE = 100;
const ROUTINE_SOCKET_WRITE_LABELS = new Set([
	'heartbeat',
	'controller ping',
	'mesh-state request',
]);

function clampNumber(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

function hkBrightnessToPct100Byte(hkBrightness: number): number {
	const hk = clampNumber(Math.round(hkBrightness), 0, 100);

	if (hk <= 0) {
		return 0;
	}

	// enforce 1–100 for ON state
	return clampNumber(hk, 1, 100);
}

function colorToneByteToMired(colorTone: number): number {
	const tone = clampNumber(Math.round(colorTone), 0, 255);
	const t = clampNumber(
		(tone - CYNC_CT_WARM_TONE) / (CYNC_CT_COOL_TONE - CYNC_CT_WARM_TONE),
		0,
		1,
	);
	return clampNumber(
		Math.round(CTC_MAX_MIRED - (t * (CTC_MAX_MIRED - CTC_MIN_MIRED))),
		CTC_MIN_MIRED,
		CTC_MAX_MIRED,
	);
}

function miredToColorToneByte(mired: number, ctMinMired: number, ctMaxMired: number): number {
	const clampedMired = clampNumber(Math.round(mired), ctMinMired, ctMaxMired);
	const coolness = (ctMaxMired - clampedMired) / (ctMaxMired - ctMinMired);
	return clampNumber(
		Math.round(CYNC_CT_WARM_TONE + (coolness * (CYNC_CT_COOL_TONE - CYNC_CT_WARM_TONE))),
		CYNC_CT_WARM_TONE,
		CYNC_CT_COOL_TONE,
	);
}
// TCP Hex Formatter: Makes packet dumps easier to compare byte-by-byte
// Formats buffers as spaced hex so working and failing packets can be visually diffed.
function formatHex(buffer: Buffer): string {
	return buffer.toString('hex').match(/.{1,2}/g)?.join(' ') ?? '';
}

function formatHexPrefix(buffer: Buffer, maxBytes = 32): string {
	const prefix = formatHex(buffer.subarray(0, maxBytes));
	return buffer.length > maxBytes ? `${prefix} ...` : prefix;
}

export type LanDeviceUpdate = {
	deviceId: string;
	on: boolean;
	brightnessPct?: number;
	lastNonZeroBrightnessPct?: number;
	rgb?: { r: number; g: number; b: number };
	colorTemperatureMired?: number;
};

export type LanDeviceUpdateListener = (update: LanDeviceUpdate) => void;

export class TcpClient {
	private transportMode: TransportMode | null = null;
	private authenticated = false;
	private connectGeneration = -1;
	private readonly openingSockets = new Set<net.Socket>();
	private authenticationBlocked = false;
	private recoverySuspended = false;
	private extrusionCount = 0;
	private extrusionCooldownUntil = 0;
	private generation = 0;
	private authenticationTimeoutMs = 15_000;
	private extrusionRetryDelayMs = 60_000;
	private authenticationTimer: NodeJS.Timeout | null = null;
	private postLoginTimer: NodeJS.Timeout | null = null;
	private authentication: { socket: net.Socket; resolve: (accepted: boolean) => void } | null = null;

	public isRecoverySuspended(): boolean {
		return this.authenticationBlocked || this.recoverySuspended || Date.now() < this.extrusionCooldownUntil;
	}

	private settleAuthentication(accepted: boolean): void {
		if (this.authenticationTimer) {
			clearTimeout(this.authenticationTimer); this.authenticationTimer = null;
		}
		const pending = this.authentication;
		this.authentication = null;
		pending?.resolve(accepted);
	}

	private handleSessionFrame(type: number, body: Buffer): boolean {
		const kind = type >> 4;
		const response = (type & 8) !== 0;
		if (kind === 1) {
			if (!response || !this.authentication || this.authentication.socket !== this.socket) {
				return true;
			}
			if (body.length !== 2) {
				this.log.warn('[Cync TCP] Malformed Xlink login response; connection suspended until restart.');
				this.authenticationBlocked = true;
				this.settleAuthentication(false); this.socket?.destroy(); return true;
			}
			const status = body[0];
			if (status === 0) {
				this.authenticated = true;
				this.settleAuthentication(true);
				this.log.debug('[Cync TCP] Xlink login accepted.');
			} else {
				this.authenticationBlocked = true;
				this.log.warn('[Cync TCP] Xlink login rejected (status %d); automatic login attempts suspended until restart or account change.', status);
				this.settleAuthentication(false); this.socket?.destroy();
			}
			return true;
		}
		if (kind === 14 && !response) {
			if (!body.length) {
				this.log.warn('[Cync TCP] Empty server disconnect frame.'); return true;
			}
			const reason = body[0];
			this.authenticated = false; this.settleAuthentication(false);
			if (reason === 3) {
				this.extrusionCount++;
				if (this.reconnectTimer) {
					clearTimeout(this.reconnectTimer); this.reconnectTimer = null;
				}
				if (this.extrusionCount > 1) {
					this.recoverySuspended = true;
					this.log.warn('[Cync TCP] Repeated Xlink extrusion; automatic recovery stopped. '
						+ 'Check duplicate instances or cloned identity storage, then restart the child bridge.');
				} else {
					this.extrusionCooldownUntil = Date.now() + this.extrusionRetryDelayMs;
					this.log.warn('[Cync TCP] Xlink session displaced (CLOUD_USER_EXTRUSION). '
						+ 'Check conflicting instances or cloned storage; one recovery attempt follows after a 60-second cooldown.');
					this.reconnectTimer = setTimeout(() => {
						this.reconnectTimer = null;
						if (this.shuttingDown) {
							return;
						}
						this.extrusionCooldownUntil = 0;
						void this.ensureConnected().then(ok => {
							if (!ok) {
								this.scheduleReconnect('recovery transport unavailable');
							}
						})
							.catch(() => this.scheduleReconnect('recovery transport unavailable'));
					}, this.extrusionRetryDelayMs);
				}
			} else {
				this.log.warn('[Cync TCP] Server disconnected Xlink (reason %d).', reason);
			}
			this.socket?.destroy(); return true;
		}
		return !this.authenticated;
	}

	private resetCommandSessionState(reason: string): void {
		this.notifyConnectionInvalidated();
		const pendingCount = this.pendingPowerCommands.size;

		for (const pending of this.pendingPowerCommands.values()) {
			clearTimeout(pending.confirmationTimer);
			pending.resolve?.(false);
		}

		this.pendingPowerCommands.clear();
		for (const pending of this.pendingMeshStateResponses.values()) {
			clearTimeout(pending.timer);
			pending.resolve(false);
		}
		this.pendingMeshStateResponses.clear();
		this.seq = 0;
		this.readBuffer = Buffer.alloc(0);

		this.log.debug(
			'[Cync TCP] Reset command session state (%s): clearedPending=%d seq=0',
			reason,
			pendingCount,
		);
	}

	public registerSwitchMapping(controllerId: number, deviceId: string): void {
		if (!Number.isFinite(controllerId)) {
			return;
		}
		this.controllerToDevice.set(controllerId, deviceId);
	}
	private preferredControllerByDevice = new Map<string, number>();
	private readonly commandChains = new Map<string, Promise<void>>();
	private homeDevices: Record<string, string[]> = {};
	private switchIdToHomeId = new Map<number, string>();
	private readonly log: CyncLogger;
	private loginCode: Uint8Array | null = null;
	private config: CyncCloudConfig | null = null;
	private deviceUpdateCb: DeviceUpdateCallback | null = null;
	private roomUpdateCb: DeviceUpdateCallback | null = null;
	private motionUpdateCb: DeviceUpdateCallback | null = null;
	private ambientUpdateCb: DeviceUpdateCallback | null = null;
	private socket: net.Socket | null = null;
	private seq = 0;
	private readBuffer = Buffer.alloc(0);
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private rawFrameListeners: RawFrameListener[] = [];
	private controllerToDevice = new Map<number, string>();
	private reconnectTimer: NodeJS.Timeout | null = null;
	private reconnectStableTimer: NodeJS.Timeout | null = null;
	private meshStateRefreshTimer: NodeJS.Timeout | null = null;
	private meshStateRefreshInFlight = false;
	private consecutiveMeshStateRefreshFailures = 0;
	private pendingMeshStateResponses = new Map<string, {
		timer: NodeJS.Timeout;
		resolve: (received: boolean) => void;
	}>();
	private reconnectAttempt = 0;
	private connectInFlight: Promise<void> | null = null;
	private shuttingDown = false;
	private hasLoggedInitialSocketConnection = false;
	private readonly unparsedFrameLogCounts = new Map<string, number>();
	private readonly lanDeviceUpdateListeners: LanDeviceUpdateListener[] = [];
	private pendingPowerCommands = new Map<string, {
		deviceId: string;
		on: boolean;
		controllerId: number;
		meshIndex: number;
		seq: number;
		sentAt: number;
		packetHex: string;
		confirmationTimer: NodeJS.Timeout;
		resolve?: (confirmed: boolean) => void;
	}>();
	public onLanDeviceUpdate(listener: LanDeviceUpdateListener): void {
		this.lanDeviceUpdateListeners.push(listener);
	}

	private readonly connectionInvalidationListeners = new Set<() => void>();

	public onConnectionInvalidated(listener: () => void): () => void {
		this.connectionInvalidationListeners.add(listener);
		return () => {
			this.connectionInvalidationListeners.delete(listener);
		};
	}

	private notifyConnectionInvalidated(): void {
		for (const listener of [...this.connectionInvalidationListeners]) {
			try {
				listener();
			} catch {
				this.log.warn('[Cync TCP] Connection invalidation observer failed.');
			}
		}
	}
	private emitLanDeviceUpdate(update: LanDeviceUpdate): void {
		for (const listener of this.lanDeviceUpdateListeners) {
			try {
				listener(update);
			} catch (err) {
				this.log.error('[Cync TCP] lan device update listener threw: %s', String(err));
			}
		}
	}

	private logUnparsedFrame(type: number, frame: Buffer, reason: string): void {
		const subtype = frame.length >= 14 ? frame[13] : undefined;
		const controllerId = frame.length >= 4 ? frame.readUInt32BE(0) : undefined;
		const seq = frame.length >= 6 ? frame.readUInt16BE(4) : undefined;
		const key = [
			type.toString(16),
			subtype === undefined ? 'none' : subtype.toString(16),
			frame.length,
			reason,
		].join(':');

		const count = (this.unparsedFrameLogCounts.get(key) ?? 0) + 1;
		this.unparsedFrameLogCounts.set(key, count);

		if (count !== 1 && count % 25 !== 0) {
			return;
		}

		this.log.debug(
			'[Cync TCP] Unparsed frame (%s): type=0x%s subtype=%s len=%d controller=%s seq=%s seen=%d prefix=%s',
			reason,
			type.toString(16).padStart(2, '0'),
			subtype === undefined ? 'n/a' : `0x${subtype.toString(16).padStart(2, '0')}`,
			frame.length,
			controllerId === undefined ? 'n/a' : `0x${controllerId.toString(16).padStart(8, '0')}`,
			seq === undefined ? 'n/a' : String(seq),
			count,
			formatHexPrefix(frame),
		);
	}

	private confirmPendingPowerCommand(
		deviceId: string,
		on: boolean,
		source: string,
	): void {
		for (const [key, pending] of this.pendingPowerCommands.entries()) {
			if (pending.deviceId !== deviceId || pending.on !== on) {
				continue;
			}

			clearTimeout(pending.confirmationTimer);
			this.preferredControllerByDevice.set(deviceId, pending.controllerId);
			pending.resolve?.(true);
			this.pendingPowerCommands.delete(key);

			this.log.info(
				'[Cync TCP] Power state confirmed by %s: device=%s on=%s controller=0x%s ageMs=%d',
				source,
				deviceId,
				String(on),
				pending.controllerId.toString(16).padStart(8, '0'),
				Date.now() - pending.sentAt,
			);
		}
	}

	private enqueueCommand<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
		// Keep every command family ordered for a bulb, while other bulbs can send
		// during its rejection window. Socket writes and sequence allocation are synchronous.
		const result = (this.commandChains.get(deviceId) ?? Promise.resolve()).then(fn);
		const tail = result.then(() => {}, () => {}).then(() => {
			// An older completion must not remove a newer queued command.
			if (this.commandChains.get(deviceId) === tail) {
				this.commandChains.delete(deviceId);
			}
		});
		this.commandChains.set(deviceId, tail);
		return result;
	}

	private parseSwitchStateFrame(frame: Buffer): {
		controllerId: number;
		on: boolean;
		brightnessPct: number;
		lastNonZeroBrightnessPct?: number;
	} | null {
		if (frame.length < 16) {
			return null;
		}

		const controllerId = frame.readUInt32BE(0);

		const marker = Buffer.from('db110201', 'hex');
		const idx = frame.indexOf(marker);

		if (idx === -1) {
			return null;
		}

		const onIndex = idx + marker.length;
		const levelIndex = onIndex + 1;

		if (levelIndex >= frame.length) {
			return null;
		}

		const onFlag = frame[onIndex];
		const levelByte = frame[levelIndex]; // device sends a byte; treat as pct
		const on = onFlag === 0x01 && levelByte > 0;
		if (on && levelByte > 100) {
			this.log.debug(
				'[Cync TCP] Legacy parse: brightness byte >100 (%d); clamping to 100',
				levelByte,
			);
		}

		// Treat the byte as 0–100 percent; clamp hard.
		const brightnessPct = on ? clampNumber(levelByte, 1, 100) : 0;
		const lastNonZeroBrightnessPct =
			levelByte > 0 ? clampNumber(levelByte, 1, 100) : undefined;

		this.log.debug(
			'[Cync TCP] Legacy parse: controllerId=%d onFlag=%d levelByte=%d -> hkPct=%d lastNonZero=%s',
			controllerId,
			onFlag,
			levelByte,
			brightnessPct,
			String(lastNonZeroBrightnessPct ?? 'none'),
		);

		return { controllerId, on, brightnessPct, lastNonZeroBrightnessPct };
	}

	private parseLanSwitchUpdate(
		frame: Buffer,
	): {
		controllerId: number;
		deviceId?: string;
		on: boolean;
		brightnessPct: number;
		lastNonZeroBrightnessPct?: number;
	} | null {
		if (frame.length < 29) {
			return null;
		}

		const controllerId = frame.readUInt32BE(0);

		const homeId = this.switchIdToHomeId.get(controllerId);
		if (!homeId) {
			return null;
		}

		const devices = this.homeDevices[homeId];
		if (!devices || devices.length === 0) {
			return null;
		}

		const typeByte = frame[13];
		if (typeByte !== 0xdb) {
			return null;
		}

		const deviceIndex = frame[21];
		const stateByte = frame[27];
		const levelByte = frame[28];

		const deviceId = deviceIndex < devices.length ? devices[deviceIndex] : undefined;

		const on = stateByte > 0;
		if (on && levelByte > 100) {
			this.log.debug(
				'[Cync TCP] LAN parse: brightness byte >100 (%d); clamping to 100',
				levelByte,
			);
		}

		// Treat the byte as 0–100 percent; clamp hard.
		const brightnessPct = on ? clampNumber(levelByte, 1, 100) : 0;
		const lastNonZeroBrightnessPct =
			levelByte > 0 ? clampNumber(levelByte, 1, 100) : undefined;

		this.log.debug(
			'[Cync TCP] LAN parse bytes: typeByte=0x%s stateByte=%d levelByte=%d -> hkPct=%d lastNonZero=%s',
			typeByte.toString(16).padStart(2, '0'),
			stateByte,
			levelByte,
			brightnessPct,
			String(lastNonZeroBrightnessPct ?? 'none'),
		);

		return { controllerId, deviceId, on, brightnessPct, lastNonZeroBrightnessPct };
	}

	private parseCompactStateFrame43(frame: Buffer): LanDeviceUpdate | null {
		if (frame.length < 26) {
			return null;
		}

		const controllerId = frame.readUInt32BE(0);
		const homeId = this.switchIdToHomeId.get(controllerId);
		if (!homeId) {
			return null;
		}

		const devices = this.homeDevices[homeId];
		if (!devices || devices.length === 0) {
			return null;
		}

		if (frame[9] !== 0x10) {
			return null;
		}

		const deviceIndex = frame[10];
		const deviceId = deviceIndex < devices.length ? devices[deviceIndex] : undefined;
		if (!deviceId) {
			return null;
		}

		const on = frame[11] > 0;
		const levelByte = frame[12];
		const colorTone = frame[13];
		const brightnessPct = on ? clampNumber(levelByte, 1, 100) : 0;
		const lastNonZeroBrightnessPct =
			levelByte > 0 ? clampNumber(levelByte, 1, 100) : undefined;
		const rgb = colorTone === 0xfe
			? { r: frame[14], g: frame[15], b: frame[16] }
			: undefined;
		const colorTemperatureMired = colorTone !== 0xfe
			? colorToneByteToMired(colorTone)
			: undefined;

		this.log.debug(
			'[Cync TCP] compact state 0x43: device=%s index=%d on=%s level=%d tone=0x%s mired=%s rgb=%o prefix=%s',
			deviceId,
			deviceIndex,
			String(on),
			levelByte,
			colorTone.toString(16).padStart(2, '0'),
			colorTemperatureMired === undefined ? 'none' : String(colorTemperatureMired),
			rgb,
			formatHexPrefix(frame),
		);

		return {
			deviceId,
			on,
			brightnessPct,
			lastNonZeroBrightnessPct,
			rgb,
			colorTemperatureMired,
		};
	}


	constructor(logger?: CyncLogger) {
		this.log = logger ?? defaultLogger;
	}

	private tryParseRgbFrom83(frame: Buffer): { r: number; g: number; b: number } | undefined {
		// Look for: db110201 01 012bfe R G B ...
		// We already know db110201 exists in these payloads (same marker used by legacy parse)
		const marker = Buffer.from('db110201', 'hex');
		const idx = frame.indexOf(marker);
		if (idx === -1) {
			return undefined;
		}

		// After marker: [onFlag][level][...]
		// We’ve observed a sub-marker "2bfe" right before RGB in your samples.
		const rgbMarker = Buffer.from('2bfe', 'hex');
		const rgbIdx = frame.indexOf(rgbMarker, idx + marker.length);
		if (rgbIdx === -1) {
			return undefined;
		}

		const start = rgbIdx + rgbMarker.length;
		if (start + 2 >= frame.length) {
			return undefined;
		}

		const r = frame[start];
		const g = frame[start + 1];
		const b = frame[start + 2];

		return { r, g, b };
	}

	public async connect(
		loginCode: Uint8Array,
		config: CyncCloudConfig,
	): Promise<void> {
		if (this.loginCode && !Buffer.from(this.loginCode).equals(Buffer.from(loginCode))) {
			await this.disconnect();
		}
		this.shuttingDown = false;
		this.loginCode = loginCode;
		this.config = config;

		if (!loginCode.length) {
			this.log.warn(
				'[Cync TCP] connect() called with empty loginCode; LAN control will remain disabled.',
			);
			return;
		}

		// Open the socket eagerly so the plugin receives unsolicited state
		// broadcasts and can emit a startup state query (see requestMeshState).
		// Previously the socket only opened on the first user-initiated SET,
		// which left HomeKit showing stale "off" state until the user toggled.
		const generation = this.generation;
		if (!await this.ensureConnected() || generation !== this.generation) {
			throw new Error('Xlink connection is not authenticated');
		}

	}

	public applyLanTopology(topology: {
		homeDevices: Record<string, string[]>;
		switchIdToHomeId: Record<number, string>;
	}): void {
		this.homeDevices = topology.homeDevices ?? {};

		this.switchIdToHomeId = new Map<number, string>();
		for (const [key, homeId] of Object.entries(topology.switchIdToHomeId ?? {})) {
			const num = Number(key);
			if (Number.isFinite(num)) {
				this.switchIdToHomeId.set(num, homeId);
			}
		}

		this.log.info(
			'[Cync TCP] LAN topology applied: homes=%d controllers=%d',
			Object.keys(this.homeDevices).length,
			this.switchIdToHomeId.size,
		);

		// If the socket is already connected when topology arrives, re-fire the
		// mesh-state query so HomeKit converges. This decouples requestMeshState
		// from the connect()→applyLanTopology() call order: whichever lands last
		// triggers the query, and an empty topology is a no-op (see requestMeshState).
		if (
			this.socket &&
			!this.socket.destroyed &&
			this.authenticated &&
			this.switchIdToHomeId.size > 0
		) {
			this.scheduleMeshStateRefresh('LAN topology applied', 0);
		}
	}

	private async ensureConnected(): Promise<boolean> {
		if (this.isRecoverySuspended() || this.shuttingDown) {
			return false;
		}
		if (this.socket && !this.socket.destroyed && this.authenticated) {
			return true;
		}

		if (!this.loginCode || !this.loginCode.length || !this.config) {
			this.log.warn('[Cync TCP] ensureConnected() called without loginCode/config; cannot open socket.');
			return false;
		}

		if (this.connectInFlight) {
			const pendingGeneration = this.connectGeneration;
			await this.connectInFlight;
			if (pendingGeneration !== this.generation && !this.shuttingDown) {
				return this.ensureConnected();
			}
			return !!(this.socket && !this.socket.destroyed && this.authenticated);
		}

		this.connectGeneration = this.generation;
		this.connectInFlight = this.establishSocket()
			.finally(() => {
				this.connectInFlight = null;
			});

		await this.connectInFlight;
		return !!(this.socket && !this.socket.destroyed && this.authenticated);
	}

	private scheduleReconnect(reason: string): void {
		if (this.isRecoverySuspended()) {
			return;
		}
		if (this.shuttingDown) {
			this.log.debug('[Cync TCP] Not scheduling reconnect (shutting down): %s', reason);
			return;
		}

		if (this.reconnectTimer) {
			return;
		}

		if (!this.loginCode || !this.loginCode.length || !this.config) {
			return;
		}

		const attempt = this.reconnectAttempt;
		const delayMs = Math.min(30_000, 1_000 * Math.pow(2, attempt));
		this.reconnectAttempt++;

		this.log.debug('[Cync TCP] Scheduling reconnect in %dms (%s)', delayMs, reason);

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;

			void (async () => {
				try {
					const connected = await this.ensureConnected();
					if (!connected) {
						this.log.debug('[Cync TCP] Reconnect attempt did not establish a socket.');
						this.scheduleReconnect('retry');
					}
				} catch (err: unknown) {
					this.log.debug('[Cync TCP] Reconnect attempt failed: %s', String(err));
					this.scheduleReconnect('retry');
				}
			})();
		}, delayMs);
	}

	private scheduleMeshStateRefresh(
		reason: string,
		delayMs = POST_COMMAND_MESH_REFRESH_DELAY_MS,
	): void {
		if (this.shuttingDown) {
			this.log.debug('[Cync TCP] Not scheduling mesh-state refresh (shutting down): %s', reason);
			return;
		}

		if (this.meshStateRefreshTimer) {
			clearTimeout(this.meshStateRefreshTimer);
		}

		this.log.debug('[Cync TCP] Scheduling mesh-state refresh in %dms (%s)', delayMs, reason);

		this.meshStateRefreshTimer = setTimeout(() => {
			this.meshStateRefreshTimer = null;
			void this.refreshMeshState(reason);
		}, delayMs);
	}

	public requestMeshStateRefresh(reason: string, delayMs = 0): void {
		this.scheduleMeshStateRefresh(reason, delayMs);
	}

	private async refreshMeshState(reason: string): Promise<void> {
		if (this.meshStateRefreshInFlight) {
			this.log.debug('[Cync TCP] Mesh-state refresh already in flight; rescheduling (%s)', reason);
			this.scheduleMeshStateRefresh(`in-flight: ${reason}`);
			return;
		}

		if (!this.socket || this.socket.destroyed || !this.authenticated) {
			this.log.debug('[Cync TCP] Mesh-state refresh skipped; socket unavailable (%s)', reason);
			return;
		}

		this.meshStateRefreshInFlight = true;
		try {
			this.log.debug('[Cync TCP] Refreshing mesh state (%s)', reason);
			const refreshed = await this.requestMeshState();
			if (refreshed) {
				this.consecutiveMeshStateRefreshFailures = 0;
			} else if (reason.includes('periodic platform refresh')) {
				this.consecutiveMeshStateRefreshFailures += 1;
				this.log.warn(
					'[Cync TCP] Periodic mesh-state health check received no valid response (%s); consecutiveFailures=%d',
					reason,
					this.consecutiveMeshStateRefreshFailures,
				);

				if (
					this.consecutiveMeshStateRefreshFailures >= MESH_STATE_FAILURES_BEFORE_RECONNECT &&
					this.socket &&
					!this.socket.destroyed
				) {
					this.log.warn('[Cync TCP] Reconnecting after repeated unanswered mesh-state refreshes.');
					this.consecutiveMeshStateRefreshFailures = 0;
					this.socket.destroy();
				}
			} else {
				this.log.debug(
					'[Cync TCP] Mesh-state reconciliation received no valid response (%s); connection health unchanged.',
					reason,
				);
			}
		} catch (err) {
			this.log.debug('[Cync TCP] Mesh-state refresh failed (%s): %s', reason, String(err));
		} finally {
			this.meshStateRefreshInFlight = false;
		}
	}

	private async establishSocket(): Promise<void> {
		const host = 'cm.gelighting.com';
		const portTLS = 23779;
		const portTCP = 23778;
		const isInitialSocketConnection = !this.hasLoggedInitialSocketConnection;
		const generation = this.generation;
		this.authenticated = false;

		if (isInitialSocketConnection) {
			this.log.info('[Cync TCP] Connecting to %s…', host);
		} else {
			this.log.debug('[Cync TCP] Connecting to %s…', host);
		}

		this.resetCommandSessionState('establishSocket');

		let socket: net.Socket | null = null;
		if (this.socket) {
			this.cleanupSocket(this.socket);
			this.socket.destroy();
			this.socket = null;
		}
		try {
			// If we already learned the best mode, reuse it.
			if (this.transportMode === 'tls_relaxed') {
				socket = await this.openTlsSocket(host, portTLS, false);
			} else if (this.transportMode === 'tcp') {
				socket = await this.openTcpSocket(host, portTCP);
			} else {
				// Default path: strict once, then downgrade and remember.
				try {
					socket = await this.openTlsSocket(host, portTLS, true);
					this.transportMode = 'tls_strict';
				} catch {
					if (this.shuttingDown || generation !== this.generation) {
						return;
					}
					this.log.debug('[Cync TCP] TLS strict failed; trying relaxed TLS…');
					try {
						socket = await this.openTlsSocket(host, portTLS, false);
						this.transportMode = 'tls_relaxed';
					} catch {
						if (this.shuttingDown || generation !== this.generation) {
							return;
						}
						this.log.debug('[Cync TCP] TLS relaxed failed; falling back to plain TCP…');
						socket = await this.openTcpSocket(host, portTCP);
						this.transportMode = 'tcp';
					}
				}
			}
		} catch (err) {
			this.log.error('[Cync TCP] Failed to connect to cloud transport.');
			this.scheduleReconnect('transport failed');
			this.socket = null;
			return;
		}

		if (this.shuttingDown || generation !== this.generation || socket.destroyed) {
			socket.destroy(); return;
		}
		this.socket = socket;
		this.attachSocketListeners(this.socket);

		const accepted = new Promise<boolean>(resolve => {
			this.authentication = { socket, resolve };
		});
		this.authenticationTimer = setTimeout(() => {
			if (this.socket !== socket) {
				return;
			}
			this.log.warn('[Cync TCP] Xlink login timed out; closing unauthenticated connection.');
			this.settleAuthentication(false); socket.destroy();
		}, this.authenticationTimeoutMs);
		if (this.loginCode && this.loginCode.length > 0) {
			try {
				this.socket.write(Buffer.from(this.loginCode));
			} catch {
				this.settleAuthentication(false); socket.destroy(); return;
			}
			if (isInitialSocketConnection) {
				this.log.info('[Cync TCP] Login code sent (%d bytes).', this.loginCode.length);
			} else {
				this.log.debug('[Cync TCP] Login code sent (%d bytes).', this.loginCode.length);
			}
		} else {
			this.log.warn('[Cync TCP] establishSocket() reached with no loginCode; skipping auth write.');
		}
		this.hasLoggedInitialSocketConnection = true;

		if (!await accepted || !this.authenticated || socket.destroyed || this.shuttingDown || this.socket !== socket || generation !== this.generation) {
			return;
		}
		this.startHeartbeat();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.reconnectStableTimer) {
			clearTimeout(this.reconnectStableTimer);
		}
		// Opening a TCP socket is not proof that the session is healthy. Cync may
		// accept login and then close the connection during discovery. Only reset
		// exponential backoff after the session has remained open for a while.
		const establishedSocket = this.socket;
		this.reconnectStableTimer = setTimeout(() => {
			this.reconnectStableTimer = null;
			if (
				!this.shuttingDown &&
				this.socket === establishedSocket &&
				!establishedSocket.destroyed
			) {
				this.reconnectAttempt = 0;
				this.log.debug(
					'[Cync TCP] Connection stable for %dms; reset reconnect backoff.',
					RECONNECT_STABLE_WINDOW_MS,
				);
			}
		}, RECONNECT_STABLE_WINDOW_MS);

		// Give the server time to finish processing the login write
		// before we ask it to dump mesh state. Runs on every reconnect, so
		// HomeKit resyncs after a network blip without user intervention.
		this.postLoginTimer = setTimeout(() => {
			if (
				!this.shuttingDown &&
				this.authenticated &&
				this.socket === establishedSocket &&
				!establishedSocket.destroyed
			) {
				this.scheduleMeshStateRefresh('socket established', 0);
			}
		}, POST_LOGIN_SETTLE_DELAY_MS);
	}

	private cleanupSocket(sock: net.Socket | null): void {
		if (!sock) {
			return;
		}

		sock.removeAllListeners('data');
		sock.removeAllListeners('close');
		sock.removeAllListeners('error');

		// Note: caller decides whether to destroy()
	}

	private awaitConnection(socket: net.Socket, event: 'connect' | 'secureConnect'): Promise<net.Socket> {
		this.openingSockets.add(socket);
		return new Promise((resolve, reject) => {
			let settled = false;
			const handlers: { timer?: NodeJS.Timeout; connected?: () => void; failed?: () => void } = {};
			const cleanup = () => {
				clearTimeout(handlers.timer);
				if (handlers.connected) {
					socket.removeListener(event, handlers.connected);
				}
				if (handlers.failed) {
					socket.removeListener('error', handlers.failed); socket.removeListener('close', handlers.failed);
				}
				this.openingSockets.delete(socket);
			};
			const connected = () => {
				if (settled) {
					return;
				}
				settled = true; cleanup(); resolve(socket);
			};
			const failed = () => {
				if (settled) {
					return;
				}
				settled = true; cleanup(); socket.destroy(); reject(new Error('Xlink transport connection failed'));
			};
			handlers.timer = setTimeout(failed, 10_000);
			handlers.connected = connected; handlers.failed = failed;
			socket.once(event, connected); socket.once('error', failed); socket.once('close', failed);
		});
	}

	private openTlsSocket(host: string, port: number, strict: boolean): Promise<net.Socket> {
		return this.awaitConnection(tls.connect({ host, port, rejectUnauthorized: strict }), 'secureConnect');
	}

	private openTcpSocket(host: string, port: number): Promise<net.Socket> {
		return this.awaitConnection(net.createConnection({ host, port }), 'connect');
	}

	private startHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
		}
		this.heartbeatTimer = setInterval(() => {
			if (!this.socket || this.socket.destroyed || !this.authenticated) {
				return;
			}
			this.writeSocket(Buffer.from('d300000000', 'hex'), 'heartbeat');
		}, 180_000);
	}

	private getControllerCandidates(deviceId: string, primaryControllerId: number): number[] {
		const preferred = this.preferredControllerByDevice.get(deviceId);

		let homeId = this.switchIdToHomeId.get(primaryControllerId);

		if (!homeId) {
			for (const [candidateHomeId, devices] of Object.entries(this.homeDevices)) {
				if (devices.includes(deviceId)) {
					homeId = candidateHomeId;
					break;
				}
			}
		}

		if (!homeId && primaryControllerId === 0 && this.switchIdToHomeId.size === 1) {
			homeId = [...this.switchIdToHomeId.values()][0];
		}

		if (!homeId) {
			return primaryControllerId > 0 ? [primaryControllerId] : [];
		}

		const controllers = [...this.switchIdToHomeId.entries()]
			.filter(([, candidateHomeId]) => candidateHomeId === homeId)
			.map(([controllerId]) => controllerId)
			.filter((controllerId) => controllerId > 0);

		const ordered = [
			preferred,
			primaryControllerId > 0 ? primaryControllerId : undefined,
			...controllers,
		].filter((controllerId): controllerId is number => controllerId !== undefined);

		const candidates = [...new Set(ordered)];

		this.log.debug(
			'[Cync TCP] controller resolution: device=%s home=%s primary=0x%s preferred=%s candidates=%s knownControllers=%s',
			deviceId,
			homeId,
			primaryControllerId.toString(16).padStart(8, '0'),
			preferred === undefined ? 'none' : `0x${preferred.toString(16).padStart(8, '0')}`,
			candidates.map((controllerId) => `0x${controllerId.toString(16).padStart(8, '0')}`).join(', '),
			[...this.switchIdToHomeId.entries()]
				.map(([controllerId, controllerHomeId]) => `0x${controllerId.toString(16).padStart(8, '0')}=>${controllerHomeId}`)
				.join(', '),
		);

		return candidates;
	}
	// LAN Controller Resolver: Infers controller when cloud device record has no switchID
	private resolvePrimaryControllerId(deviceId: string, rawControllerId: unknown): number | undefined {
		const controllerId = Number(rawControllerId);

		if (Number.isFinite(controllerId) && controllerId > 0) {
			return controllerId;
		}

		for (const [homeId, devices] of Object.entries(this.homeDevices)) {
			if (!devices.includes(deviceId)) {
				continue;
			}

			const controllers = [...this.switchIdToHomeId.entries()]
				.filter(([, controllerHomeId]) => controllerHomeId === homeId)
				.map(([candidateControllerId]) => candidateControllerId)
				.filter((candidateControllerId) => candidateControllerId > 0);

			if (controllers.length > 0) {
				const fallbackControllerId = controllers[0];

				this.log.debug(
					'[Cync TCP] inferred initial controller for device=%s from topology: home=%s controller=0x%s candidates=%d',
					deviceId,
					homeId,
					fallbackControllerId.toString(16).padStart(8, '0'),
					controllers.length,
				);

				return fallbackControllerId;
			}
		}
		if (this.switchIdToHomeId.size === 1) {
			const fallbackControllerId = [...this.switchIdToHomeId.keys()][0];

			this.log.debug(
				'[Cync TCP] inferred controller for device=%s from single global controller: controller=0x%s',
				deviceId,
				fallbackControllerId.toString(16).padStart(8, '0'),
			);

			return fallbackControllerId;
		}
		return undefined;
	}
	// Reliable Controller Sender: Retries LAN packets through alternate controllers until state confirmation
	// Centralizes controller failover so power, brightness, color temperature, and RGB commands use the same resilient routing.
	private async sendWithControllerRetry(
		deviceId: string,
		record: Record<string, unknown>,
		expectedOn: boolean,
		packetBuilder: (controllerId: number, seq: number) => Buffer,
		logLabel: string,
	): Promise<void> {
		const controllerId = this.resolvePrimaryControllerId(deviceId, record.switch_controller);
		const meshIndex = Number(record.mesh_id);

		if (controllerId === undefined || !Number.isFinite(meshIndex)) {
			this.log.warn(
				'[Cync TCP] %s: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
				logLabel,
				deviceId,
				record.switch_controller,
				record.mesh_id,
			);
			return;
		}

		const socket = this.socket;
		if (!socket || socket.destroyed || !this.authenticated) {
			this.log.warn('[Cync TCP] %s: socket disappeared before command send.', logLabel);
			return;
		}

		const controllerCandidates = this.getControllerCandidates(deviceId, controllerId);

		this.log.debug(
			'[Cync TCP] %s controller candidates for device=%s primary=0x%s candidates=%s',
			logLabel,
			deviceId,
			controllerId.toString(16).padStart(8, '0'),
			controllerCandidates.map((candidate) => `0x${candidate.toString(16).padStart(8, '0')}`).join(', '),
		);

		for (const candidateControllerId of controllerCandidates) {
			const seq = this.nextSeq();
			const packet = packetBuilder(candidateControllerId, seq);

			const rejected = await new Promise<boolean>((resolve) => {
				const pendingKey = `${candidateControllerId}:${seq}`;
				const confirmationTimer = setTimeout(() => {
					const pending = this.pendingPowerCommands.get(pendingKey);
					if (!pending) {
						return;
					}

					this.pendingPowerCommands.delete(pendingKey);

					this.log.debug(
						'[Cync TCP] No matching ON/OFF report within %dms after %s send; physical result unknown (not a command failure): '
						+ 'device=%s expectedOn=%s controller=0x%s seq=%d',
						POWER_STATE_CONFIRM_TIMEOUT_MS,
						logLabel,
						deviceId,
						String(expectedOn),
						candidateControllerId.toString(16).padStart(8, '0'),
						seq,
					);
				}, POWER_STATE_CONFIRM_TIMEOUT_MS);

				this.pendingPowerCommands.set(pendingKey, {
					deviceId,
					on: expectedOn,
					controllerId: candidateControllerId,
					meshIndex,
					seq,
					sentAt: Date.now(),
					packetHex: packet.toString('hex'),
					confirmationTimer,
					resolve: (confirmed) => resolve(!confirmed),
				});

				this.writeSocket(packet, logLabel);

				this.log.info(
					'[Cync TCP] Sent %s packet: device=%s on=%s seq=%d controller=0x%s',
					logLabel,
					deviceId,
					String(expectedOn),
					seq,
					candidateControllerId.toString(16).padStart(8, '0'),
				);

				setTimeout(() => resolve(false), 300);
			});

			if (!rejected) {
				this.preferredControllerByDevice.set(deviceId, candidateControllerId);

				this.log.debug(
					'[Cync TCP] %s sent without immediate transport rejection; awaiting optional ON/OFF feedback: device=%s controller=0x%s',
					logLabel,
					deviceId,
					candidateControllerId.toString(16).padStart(8, '0'),
				);

				this.scheduleMeshStateRefresh(`${logLabel} command accepted`);

				return;
			}
		}
		this.log.warn(
			'[Cync TCP] %s command transport rejected for device=%s on=%s after trying %d controller(s).',
			logLabel,
			deviceId,
			String(expectedOn),
			controllerCandidates.length,
		);
	}
	private nextSeq(): number {
		if (this.seq === 65535) {
			this.seq = 1;
		} else {
			this.seq++;
		}
		return this.seq;
	}

	private buildPowerPacket(
		controllerId: number,
		meshId: number,
		on: boolean,
		seq: number,
	): Buffer {
		const header = Buffer.from('730000001f', 'hex');

		const switchBytes = Buffer.alloc(4);
		switchBytes.writeUInt32BE(controllerId, 0);

		const seqBytes = Buffer.alloc(2);
		seqBytes.writeUInt16BE(seq, 0);

		const middle = Buffer.from('007e00000000f8d00d000000000000', 'hex');

		const meshBytes = Buffer.alloc(2);
		meshBytes.writeUInt16LE(meshId, 0);

		const tail = Buffer.from(on ? 'd00000010000' : 'd00000000000', 'hex');

		const checksumSeed = on ? 430 : 429;
		const checksumByte =
			(checksumSeed + meshBytes[0] + meshBytes[1]) & 0xff;
		const checksum = Buffer.from([checksumByte]);

		const end = Buffer.from('7e', 'hex');

		return Buffer.concat([
			header,
			switchBytes,
			seqBytes,
			middle,
			meshBytes,
			tail,
			checksum,
			end,
		]);
	}

	private buildComboPacket(
		controllerId: number,
		meshId: number,
		on: boolean,
		brightnessLevel: number,
		colorTone: number,
		rgb: { r: number; g: number; b: number },
		seq: number,
	): Buffer {
		const header = Buffer.from('7300000022', 'hex');

		const switchBytes = Buffer.alloc(4);
		switchBytes.writeUInt32BE(controllerId, 0);

		const seqBytes = Buffer.alloc(2);
		seqBytes.writeUInt16BE(seq, 0);

		const middle = Buffer.from('007e00000000f8f010000000000000', 'hex');

		const meshBytes = Buffer.alloc(2);
		meshBytes.writeUInt16LE(meshId, 0);

		const tailPrefix = Buffer.from('f00000', 'hex');

		const onByte = on ? 1 : 0;
		const brightnessByte = Math.max(0, Math.min(255, Math.round(brightnessLevel)));
		const colorToneByte = Math.max(0, Math.min(255, Math.round(colorTone)));

		const r = Math.max(0, Math.min(255, Math.round(rgb.r)));
		const g = Math.max(0, Math.min(255, Math.round(rgb.g)));
		const b = Math.max(0, Math.min(255, Math.round(rgb.b)));

		const rgbBytes = Buffer.from([r, g, b]);

		const checksumSeed =
				496 +
				meshBytes[0] +
				meshBytes[1] +
				onByte +
				brightnessByte +
				colorToneByte +
				r +
				g +
				b;

		const checksum = Buffer.from([checksumSeed & 0xff]);
		const end = Buffer.from('7e', 'hex');

		return Buffer.concat([
			header,
			switchBytes,
			seqBytes,
			middle,
			meshBytes,
			tailPrefix,
			Buffer.from([onByte]),
			Buffer.from([brightnessByte]),
			Buffer.from([colorToneByte]),
			rgbBytes,
			checksum,
			end,
		]);
	}

	private buildRunModePacket(
		controllerId: number,
		meshId: number,
		mode: number,
		index: number,
		seq: number,
	): Buffer {
		const header = Buffer.from('7300000020', 'hex');

		const switchBytes = Buffer.alloc(4);
		switchBytes.writeUInt32BE(controllerId, 0);

		const seqBytes = Buffer.alloc(2);
		seqBytes.writeUInt16BE(seq, 0);

		const meshBytes = Buffer.alloc(2);
		meshBytes.writeUInt16LE(meshId, 0);

		const modeByte = clampNumber(Math.round(mode), 0, 255);
		const indexByte = clampNumber(Math.round(index), 0, 255);
		const randomByte = Math.floor(Math.random() * 256);

		const command = Buffer.from([
			0xe2, 0x11, 0x02, 0x07,
			modeByte,
			indexByte,
			randomByte,
		]);

		const xlinkPayload = Buffer.concat([
			Buffer.from([
				0x7e,
				0x00, 0x00, 0x00, 0x00,
				0xf8,
				0xe2,
				0x0e, 0x00,
				0x00, 0x00, 0x00,
				0x00, 0x00,
			]),
			meshBytes,
			command,
		]);

		let checksum = 0;
		for (const byte of Buffer.concat([
			Buffer.from([0xe2, 0x0e, 0x00]),
			Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00]),
			meshBytes,
			command,
		])) {
			checksum = (checksum + byte) & 0xff;
		}

		return Buffer.concat([
			header,
			switchBytes,
			seqBytes,
			Buffer.from([0x00]),
			xlinkPayload,
			Buffer.from([checksum, 0x7e]),
		]);
	}

	// Mesh State Query: requests a snapshot of every device's on/off, brightness, CT, and RGB
	// from a controller. Used on each successful TCP connect so HomeKit shows the correct
	// state without waiting for the user to toggle a light.
	//
	//   outer: 73 00 00 00 18                 (type=0x73, inner length=24)
	//   inner: <ctrl:4> <seq:2>
	//          00 7e 00 00 00 00 f8 52 06    (pipe wrapper + subtype 0x52 + payload len 6)
	//          00 00 00 ff ff 00              (payload)
	//          00 56 7e                       (pad + checksum 0x56 + frame terminator 0x7e)
	private buildMeshInfoRequest(controllerId: number, seq: number): Buffer {
		const header = Buffer.from('7300000018', 'hex');

		const switchBytes = Buffer.alloc(4);
		switchBytes.writeUInt32BE(controllerId, 0);

		const seqBytes = Buffer.alloc(2);
		seqBytes.writeUInt16BE(seq, 0);

		const body = Buffer.from('007e00000000f85206000000ffff0000567e', 'hex');

		return Buffer.concat([header, switchBytes, seqBytes, body]);
	}

	// Connection Warm-Up Ping: Sends 0xa3 to every controller before asking for mesh state.
	// The cloud appears to require this handshake — without it,
	// the 0x52 GetStatusPaginated query is answered with a 0x7b/0x01 rejection.
	private buildControllerPing(controllerId: number, seq: number): Buffer {
		const header = Buffer.from('a300000007', 'hex');

		const switchBytes = Buffer.alloc(4);
		switchBytes.writeUInt32BE(controllerId, 0);

		const seqBytes = Buffer.alloc(2);
		seqBytes.writeUInt16BE(seq, 0);

		const tail = Buffer.from('00', 'hex');

		return Buffer.concat([header, switchBytes, seqBytes, tail]);
	}

	private waitForMeshStateResponse(homeId: string): Promise<boolean> {
		const previous = this.pendingMeshStateResponses.get(homeId);
		if (previous) {
			clearTimeout(previous.timer);
			previous.resolve(false);
		}

		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pendingMeshStateResponses.delete(homeId);
				resolve(false);
			}, MESH_STATE_RESPONSE_TIMEOUT_MS);

			this.pendingMeshStateResponses.set(homeId, { timer, resolve });
		});
	}

	private resolveMeshStateResponse(homeId: string): void {
		const pending = this.pendingMeshStateResponses.get(homeId);
		if (!pending) {
			return;
		}

		clearTimeout(pending.timer);
		this.pendingMeshStateResponses.delete(homeId);
		pending.resolve(true);
	}

	private async requestMeshState(): Promise<boolean> {
		const socket = this.socket;
		if (!socket || socket.destroyed || !this.authenticated) {
			return false;
		}
		const isCurrentSocket = () => this.socket === socket && !socket.destroyed && this.authenticated;

		// Topology may not be applied yet if connect() raced ahead of
		// applyLanTopology(). In that case bail out — applyLanTopology() will
		// re-fire this once it has the controller/home maps.
		if (this.switchIdToHomeId.size === 0) {
			this.log.debug(
				'[Cync TCP] requestMeshState skipped: LAN topology not yet applied.',
			);
			return false;
		}

		// Step 1: ping every known controller ~150ms apart.
		for (const controllerId of this.switchIdToHomeId.keys()) {
			if (!isCurrentSocket()) {
				return false;
			}
			const seq = this.nextSeq();
			const packet = this.buildControllerPing(controllerId, seq);
			this.writeSocket(packet, 'controller ping');

			this.log.debug(
				'[Cync TCP] Mesh-state warm-up ping: controller=0x%s seq=%d',
				controllerId.toString(16).padStart(8, '0'),
				seq,
			);

			await new Promise((resolve) => setTimeout(resolve, 150));
		}

		// Step 2: give the cloud a moment to mark the connection as active before asking
		// for state.
		await new Promise((resolve) => setTimeout(resolve, 500));

		if (!isCurrentSocket()) {
			return false;
		}

		// Step 3: query each home until one of its controllers returns a valid response.
		const homes = [...new Set(this.switchIdToHomeId.values())];
		let refreshedHomes = 0;
		for (const homeId of homes) {
			const controllers = [...this.switchIdToHomeId.entries()]
				.filter(([, candidateHomeId]) => candidateHomeId === homeId)
				.map(([controllerId]) => controllerId);

			for (const controllerId of controllers) {
				if (!isCurrentSocket()) {
					return false;
				}

				const response = this.waitForMeshStateResponse(homeId);
				const seq = this.nextSeq();
				const packet = this.buildMeshInfoRequest(controllerId, seq);
				this.writeSocket(packet, 'mesh-state request');

				this.log.debug(
					'[Cync TCP] Requested mesh state: controller=0x%s home=%s seq=%d packet=%s',
					controllerId.toString(16).padStart(8, '0'),
					homeId,
					seq,
					formatHex(packet),
				);

				if (await response) {
					refreshedHomes += 1;
					break;
				}

				if (!isCurrentSocket()) {
					return false;
				}

				this.log.debug(
					'[Cync TCP] Mesh-state request timed out: controller=0x%s home=%s; trying next controller',
					controllerId.toString(16).padStart(8, '0'),
					homeId,
				);
			}
		}

		return homes.length > 0 && refreshedHomes === homes.length;
	}

	public async activateLightShow(
		deviceId: string,
		showIndex: number,
	): Promise<boolean> {
		return this.enqueueCommand(deviceId, async () => {
			if (!this.config) {
				this.log.warn('[Cync TCP] activateLightShow: no config available.');
				return false;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] activateLightShow: socket not ready even after reconnect attempt.',
				);
				return false;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] activateLightShow: unknown deviceId=%s', deviceId);
				return false;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] activateLightShow: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return false;
			}

			const controllerId = this.resolvePrimaryControllerId(
				deviceId,
				record.switch_controller,
			);

			if (controllerId === undefined) {
				this.log.warn(
					'[Cync TCP] activateLightShow: device %s missing controller (switch_controller=%o)',
					deviceId,
					record.switch_controller,
				);
				return false;
			}

			const controllerCandidates = this.getControllerCandidates(deviceId, controllerId);

			for (const candidateControllerId of controllerCandidates) {
				const messageId = this.nextSeq();
				const packet = this.buildRunModePacket(
					candidateControllerId,
					meshIndex,
					1,
					showIndex,
					messageId,
				);

				this.writeSocket(packet, 'light show');

				this.preferredControllerByDevice.set(deviceId, candidateControllerId);

				this.log.info(
					'[Cync TCP] Activated light show: device=%s showIndex=%d controller=0x%s seq=%d',
					deviceId,
					showIndex,
					candidateControllerId.toString(16).padStart(8, '0'),
					messageId,
				);

				return true;
			}

			return false;
		});
	}

	public async exitRunMode(deviceId: string): Promise<boolean> {
		return this.enqueueCommand(deviceId, async () => {
			if (!this.config) {
				this.log.warn('[Cync TCP] exitRunMode: no config available.');
				return false;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn('[Cync TCP] exitRunMode: socket not ready.');
				return false;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] exitRunMode: unknown deviceId=%s', deviceId);
				return false;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);
			const controllerId = this.resolvePrimaryControllerId(deviceId, record.switch_controller);

			if (controllerId === undefined || !Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] exitRunMode: device %s missing LAN fields',
					deviceId,
				);
				return false;
			}

			const controllerCandidates = this.getControllerCandidates(deviceId, controllerId);

			for (const candidateControllerId of controllerCandidates) {
				const messageId = this.nextSeq();
				const packet = this.buildRunModePacket(
					candidateControllerId,
					meshIndex,
					0,
					0,
					messageId,
				);

				this.writeSocket(packet, 'run mode exit');

				this.preferredControllerByDevice.set(deviceId, candidateControllerId);

				this.log.info(
					'[Cync TCP] Exited run mode: device=%s controller=0x%s seq=%d',
					deviceId,
					candidateControllerId.toString(16).padStart(8, '0'),
					messageId,
				);

				return true;
			}

			return false;
		});
	}

	public async activateMusicShow(
		deviceId: string,
		showIndex: number,
	): Promise<boolean> {
		return this.enqueueCommand(deviceId, async () => {
			if (!this.config) {
				this.log.warn('[Cync TCP] activateMusicShow: no config available.');
				return false;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] activateMusicShow: socket not ready even after reconnect attempt.',
				);
				return false;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] activateMusicShow: unknown deviceId=%s', deviceId);
				return false;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] activateMusicShow: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return false;
			}

			const controllerId = this.resolvePrimaryControllerId(
				deviceId,
				record.switch_controller,
			);

			if (controllerId === undefined) {
				this.log.warn(
					'[Cync TCP] activateMusicShow: device %s missing controller (switch_controller=%o)',
					deviceId,
					record.switch_controller,
				);
				return false;
			}

			const controllerCandidates = this.getControllerCandidates(deviceId, controllerId);

			for (const candidateControllerId of controllerCandidates) {
				const messageId = this.nextSeq();
				const packet = this.buildRunModePacket(
					candidateControllerId,
					meshIndex,
					2,
					showIndex,
					messageId,
				);

				this.writeSocket(packet, 'music show');

				this.preferredControllerByDevice.set(deviceId, candidateControllerId);

				this.log.info(
					'[Cync TCP] Activated music show: device=%s showIndex=%d controller=0x%s seq=%d',
					deviceId,
					showIndex,
					candidateControllerId.toString(16).padStart(8, '0'),
					messageId,
				);

				return true;
			}

			return false;
		});
	}

	public async activateMultiColorScheme(
		deviceId: string,
		schemeIndex: number,
	): Promise<boolean> {
		return this.enqueueCommand(deviceId, async () => {
			if (!this.config) {
				this.log.warn('[Cync TCP] activateMultiColorScheme: no config available.');
				return false;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] activateMultiColorScheme: socket not ready even after reconnect attempt.',
				);
				return false;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] activateMultiColorScheme: unknown deviceId=%s', deviceId);
				return false;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] activateMultiColorScheme: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return false;
			}

			const controllerId = this.resolvePrimaryControllerId(
				deviceId,
				record.switch_controller,
			);

			if (controllerId === undefined) {
				this.log.warn(
					'[Cync TCP] activateMultiColorScheme: device %s missing controller (switch_controller=%o)',
					deviceId,
					record.switch_controller,
				);
				return false;
			}

			const controllerCandidates = this.getControllerCandidates(deviceId, controllerId);

			for (const candidateControllerId of controllerCandidates) {
				const messageId = this.nextSeq();
				const packet = this.buildRunModePacket(
					candidateControllerId,
					meshIndex,
					4,
					schemeIndex,
					messageId,
				);

				this.writeSocket(packet, 'multi color scheme');

				this.preferredControllerByDevice.set(deviceId, candidateControllerId);

				this.log.info(
					'[Cync TCP] Activated MultiColor scheme: device=%s schemeIndex=%d controller=0x%s seq=%d',
					deviceId,
					schemeIndex,
					candidateControllerId.toString(16).padStart(8, '0'),
					messageId,
				);

				return true;
			}

			return false;
		});
	}

	// Mesh State Response Parser: decodes the paginated 0x52 response into per-device updates.
	//
	// Frame layout (after the outer 5-byte header has already been stripped by processIncoming):
	//   [ctrl:4] [seq:2] 00 7e 00 00 00 00 f8 52 <innerLen> 00 00 00 00 00 00 <records...> <chk> 7e
	// Records start at body offset 22 and are 24 bytes each.
	//   [0]=deviceIndex, [8]=isOn, [12]=brightness(0-100),
	//   [16]=colorTone (0xfe means RGB mode), [20..22]=R,G,B
	private parsePaginatedStateResponse(frame: Buffer): void {
		if (frame.length < 51 || frame[13] !== 0x52) {
			return;
		}

		const controllerId = frame.readUInt32BE(0);
		const homeId = this.switchIdToHomeId.get(controllerId);
		if (!homeId) {
			return;
		}

		const devices = this.homeDevices[homeId];
		if (!devices || devices.length === 0) {
			return;
		}

		this.resolveMeshStateResponse(homeId);

		const recordsStart = 22;
		// Trailing checksum (1 byte) + frame terminator (0x7e) sit after the records,
		// so require strictly more than 24 bytes remaining.
		for (let off = recordsStart; off + 24 < frame.length; off += 24) {
			const rec = frame.subarray(off, off + 24);
			const deviceIndex = rec[0];
			const on = rec[8] > 0;
			const levelByte = rec[12];
			const colorTone = rec[16];

			const deviceId = deviceIndex < devices.length ? devices[deviceIndex] : undefined;
			if (!deviceId) {
				continue;
			}

			const brightnessPct = on ? clampNumber(levelByte, 1, 100) : 0;
			const lastNonZeroBrightnessPct =
				levelByte > 0 ? clampNumber(levelByte, 1, 100) : undefined;
			const rgb = colorTone === 0xfe
				? { r: rec[20], g: rec[21], b: rec[22] }
				: undefined;
			const colorTemperatureMired = colorTone !== 0xfe
				? colorToneByteToMired(colorTone)
				: undefined;

			this.log.debug(
				'[Cync TCP] mesh state record: device=%s index=%d on=%s level=%d ct=%d mired=%s rgb=%o',
				deviceId,
				deviceIndex,
				String(on),
				levelByte,
				colorTone,
				colorTemperatureMired === undefined ? 'none' : String(colorTemperatureMired),
				rgb,
			);

			this.emitLanDeviceUpdate({
				deviceId,
				on,
				brightnessPct,
				lastNonZeroBrightnessPct,
				rgb,
				colorTemperatureMired,
			});
			this.confirmPendingPowerCommand(deviceId, on, 'mesh state');
		}
	}

	public async disconnect(): Promise<void> {
		this.log.info('[Cync TCP] disconnect() called.');
		this.shuttingDown = true;
		this.generation++;
		for (const opening of this.openingSockets) {
			opening.destroy();
		}
		this.authenticated = false;
		this.settleAuthentication(false);
		this.authenticationBlocked = false; this.recoverySuspended = false;
		this.extrusionCount = 0; this.extrusionCooldownUntil = 0;
		if (this.postLoginTimer) {
			clearTimeout(this.postLoginTimer); this.postLoginTimer = null;
		}
		this.resetCommandSessionState('establishSocket');

		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.reconnectStableTimer) {
			clearTimeout(this.reconnectStableTimer);
			this.reconnectStableTimer = null;
		}
		this.reconnectAttempt = 0;

		if (this.meshStateRefreshTimer) {
			clearTimeout(this.meshStateRefreshTimer);
			this.meshStateRefreshTimer = null;
		}
		this.meshStateRefreshInFlight = false;

		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}

		if (this.socket) {
			this.cleanupSocket(this.socket);
			this.socket.destroy();
			this.socket = null;
		}
	}

	public onDeviceUpdate(cb: DeviceUpdateCallback): void {
		this.log.info('[Cync TCP] device update subscriber registered.');
		this.deviceUpdateCb = cb;
	}

	public onRoomUpdate(cb: DeviceUpdateCallback): void {
		this.roomUpdateCb = cb;
	}

	public onMotionUpdate(cb: DeviceUpdateCallback): void {
		this.motionUpdateCb = cb;
	}

	public onAmbientUpdate(cb: DeviceUpdateCallback): void {
		this.ambientUpdateCb = cb;
	}

	public onRawFrame(listener: RawFrameListener): void {
		this.rawFrameListeners.push(listener);
	}

	public async setSwitchState(
		deviceId: string,
		params: { on: boolean },
	): Promise<void> {
		return this.enqueueCommand(deviceId, async () => {
			if (!this.config) {
				this.log.warn('[Cync TCP] No config available.');
				return;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] Cannot send, socket not ready even after reconnect attempt.',
				);
				return;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] Unknown deviceId=%s', deviceId);
				return;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] Device %s is missing mesh_id=%o',
					deviceId,
					record.mesh_id,
				);
				return;
			}

			await this.sendWithControllerRetry(
				deviceId,
				record,
				params.on,
				(candidateControllerId, seq) => this.buildPowerPacket(
					candidateControllerId,
					meshIndex,
					params.on,
					seq,
				),
				'power',
			);
		});
	}

	/**
	 * Color Temperature Sender: Drives tunable-white via the combo_control tone byte (HomeKit mired → 0–255)
	 */
	public async setColorTemperature(
		deviceId: string,
		params: { mired: number; brightnessPct?: number; ctMinMired?: number; ctMaxMired?: number; invertTone?: boolean },
		_deviceType?: number,
	): Promise<void> {
		return this.enqueueCommand(deviceId, async () => {
			void _deviceType;
			if (!this.config) {
				this.log.warn('[Cync TCP] setColorTemperature: no config available.');
				return;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] setColorTemperature: socket not ready even after reconnect attempt.',
				);
				return;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] setColorTemperature: unknown deviceId=%s', deviceId);
				return;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] setColorTemperature: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return;
			}

			const ctMinMired = Number.isFinite(Number(params.ctMinMired)) ? Number(params.ctMinMired) : 153; // ~6500K
			const ctMaxMired = Number.isFinite(Number(params.ctMaxMired)) ? Number(params.ctMaxMired) : 500; // ~2000K

			const mired = clampNumber(Number(params.mired), ctMinMired, ctMaxMired);
			if (!Number.isFinite(mired)) {
				this.log.warn('[Cync TCP] setColorTemperature: invalid mired=%o', params.mired);
				return;
			}

			const hkBrightness = Math.max(0, Math.min(100, Math.round(params.brightnessPct ?? 100)));
			const on = hkBrightness > 0;
			const level = hkBrightnessToPct100Byte(hkBrightness);

			const tone = miredToColorToneByte(mired, ctMinMired, ctMaxMired);

			await this.sendWithControllerRetry(
				deviceId,
				record,
				on,
				(candidateControllerId, seq) => this.buildComboPacket(
					candidateControllerId,
					meshIndex,
					on,
					level,
					tone,
					{ r: 255, g: 255, b: 255 },
					seq,
				),
				'combo CT',
			);
		});
	}

	/**
	 * Brightness Sender: Sends brightness-only combo_control without touching RGB mode
	 */
	public async setBrightness(
		deviceId: string,
		brightnessPct: number,
		_deviceType?: number,
		colorState?: {
			colorActive?: boolean;
			rgb?: { r: number; g: number; b: number };
		},
	): Promise<void> {
		return this.enqueueCommand(deviceId, async () => {
			void _deviceType;
			if (!this.config) {
				this.log.warn('[Cync TCP] setBrightness: no config available.');
				return;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] setBrightness: socket not ready even after reconnect attempt.',
				);
				return;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] setBrightness: unknown deviceId=%s', deviceId);
				return;
			}

			const record = device as Record<string, unknown>;
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] setBrightness: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return;
			}

			const clamped = Math.max(0, Math.min(100, Number(brightnessPct)));
			if (!Number.isFinite(clamped)) {
				this.log.warn('[Cync TCP] setBrightness: invalid brightnessPct=%o', brightnessPct);
				return;
			}

			const on = clamped > 0;
			const level = hkBrightnessToPct100Byte(clamped);

			const fallbackRgb = { r: 255, g: 255, b: 255 };

			const rgbToSend: { r: number; g: number; b: number } =
				colorState?.colorActive === true && colorState.rgb
					? colorState.rgb
					: fallbackRgb;

			await this.sendWithControllerRetry(
				deviceId,
				record,
				on,
				(candidateControllerId, seq) => this.buildComboPacket(
					candidateControllerId,
					meshIndex,
					on,
					level,
					254,
					rgbToSend,
					seq,
				),
				'combo brightness',
			);
		});
	}

	public async setColor(
		deviceId: string,
		rgb: { r: number; g: number; b: number },
		brightnessPct?: number,
		_deviceType?: number,
	): Promise<void> {
		return this.enqueueCommand(deviceId, async () => {
			void _deviceType;
			if (!this.config) {
				this.log.warn('[Cync TCP] setColor: no config available.');
				return;
			}

			const connected = await this.ensureConnected();
			if (!connected || !this.socket || this.socket.destroyed) {
				this.log.warn(
					'[Cync TCP] setColor: socket not ready even after reconnect attempt.',
				);
				return;
			}

			const device = this.findDevice(deviceId);
			if (!device) {
				this.log.warn('[Cync TCP] setColor: unknown deviceId=%s', deviceId);
				return;
			}

			const record = device as Record<string, unknown>;
			this.log.debug(
				'[Cync TCP] device type candidates: device_type=%o deviceType=%o device_type_id=%o deviceTypeId=%o',
				record.device_type,
				record.deviceType,
				record.device_type_id,
				record.deviceTypeId,
			);
			const meshIndex = Number(record.mesh_id);

			if (!Number.isFinite(meshIndex)) {
				this.log.warn(
					'[Cync TCP] setColor: device %s missing LAN fields (switch_controller=%o mesh_id=%o)',
					deviceId,
					record.switch_controller,
					record.mesh_id,
				);
				return;
			}

			const hkBrightness = Math.max(0, Math.min(100, Math.round(brightnessPct ?? 100)));
			const on = hkBrightness > 0;

			const level = hkBrightnessToPct100Byte(hkBrightness);

			const r = Math.max(0, Math.min(255, Math.round(rgb.r)));
			const g = Math.max(0, Math.min(255, Math.round(rgb.g)));
			const b = Math.max(0, Math.min(255, Math.round(rgb.b)));

			await this.sendWithControllerRetry(
				deviceId,
				record,
				on,
				(candidateControllerId, seq) => this.buildComboPacket(
					candidateControllerId,
					meshIndex,
					on,
					level,
					254,
					{ r, g, b },
					seq,
				),
				'combo color',
			);
		});
	}

	private findDevice(deviceId: string) {
		for (const mesh of this.config?.meshes ?? []) {
			for (const dev of mesh.devices ?? []) {
				const record = dev as Record<string, unknown>;
				const devDeviceId = record.device_id !== undefined && record.device_id !== null
					? String(record.device_id)
					: undefined;
				const devId = record.id !== undefined && record.id !== null
					? String(record.id)
					: undefined;

				if (devDeviceId === deviceId || devId === deviceId) {
					return dev;
				}
			}
		}
		return null;
	}

	private attachSocketListeners(socket: net.Socket): void {
		socket.on('data', (chunk) => {
			if (this.socket !== socket || socket.destroyed) {
				return;
			}
			// Deep packet debugging only:
			// this.log.debug(
			//	'[Cync TCP] RX raw chunk bytes=%d hex=%s',
			//	chunk.byteLength,
			//	formatHex(chunk),
			// );

			this.log.debug('[Cync TCP] received %d bytes from server', chunk.byteLength);

			this.readBuffer = Buffer.concat([this.readBuffer, chunk]);
			this.processIncoming();
		});

		socket.on('close', (hadError) => {
			if (this.socket !== socket) {
				return;
			}
			this.authenticated = false;
			this.settleAuthentication(false);
			if (this.postLoginTimer) {
				clearTimeout(this.postLoginTimer); this.postLoginTimer = null;
			}
			if (this.meshStateRefreshTimer) {
				clearTimeout(this.meshStateRefreshTimer); this.meshStateRefreshTimer = null;
			}
			this.log.debug(
				'[Cync TCP] Socket closed%s.',
				hadError ? ' after error' : '',
			);
			this.resetCommandSessionState('establishSocket');

			if (this.heartbeatTimer) {
				clearInterval(this.heartbeatTimer);
				this.heartbeatTimer = null;
			}
			if (this.reconnectStableTimer) {
				clearTimeout(this.reconnectStableTimer);
				this.reconnectStableTimer = null;
			}

			this.cleanupSocket(socket);
			if (this.socket === socket) {
				this.socket = null;
			}

			this.scheduleReconnect(hadError ? 'socket closed after error' : 'socket closed');
		});

		socket.on('error', () => {
			if (this.socket !== socket) {
				return;
			}
			this.log.error('[Cync TCP] Cloud transport error.');
			this.notifyConnectionInvalidated();
			this.authenticated = false; this.settleAuthentication(false); socket.destroy();
		});
	}

	private writeSocket(packet: Buffer, label: string): void {
		if (!this.socket || this.socket.destroyed || !this.authenticated) {
			if (ROUTINE_SOCKET_WRITE_LABELS.has(label)) {
				this.log.debug('[Cync TCP] %s: socket not available for write.', label);
			} else {
				this.log.warn('[Cync TCP] %s: socket not available for write.', label);
			}
			return;
		}

		this.log.debug(
			'[Cync TCP] TX raw %s bytes=%d hex=%s',
			label,
			packet.byteLength,
			formatHex(packet),
		);

		this.socket.write(packet);
	}

	private processIncoming(): void {
		while (this.readBuffer.length >= 5) {
			const type = this.readBuffer.readUInt8(0);
			const len = this.readBuffer.readUInt32BE(1);
			const total = 5 + len;
			if (len > 1024 * 1024) {
				this.log.warn('[Cync TCP] Invalid cloud frame length; connection closed.');
				this.authenticationBlocked = true; this.settleAuthentication(false);
				this.readBuffer = Buffer.alloc(0); this.socket?.destroy(); return;
			}

			if (this.readBuffer.length < total) {
				return;
			}

			const body = this.readBuffer.subarray(5, total);
			this.readBuffer = this.readBuffer.subarray(total);
			if (this.handleSessionFrame(type, body)) {
				continue;
			}

			// Debug log with full hex dump so we can reverse-engineer the protocol
			this.log.debug(
				'[Cync TCP] frame type=0x%s len=%d',
				type.toString(16).padStart(2, '0'),
				len,
			);

			if (type === 0x7b && body.length >= 6) {
				const controllerId = body.readUInt32BE(0);
				const seq = body.readUInt16BE(4);
				const pendingKey = `${controllerId}:${seq}`;
				const pending = this.pendingPowerCommands.get(pendingKey);
				const ageMs = pending ? Date.now() - pending.sentAt : undefined;

				this.log.debug(
					'[Cync TCP] ACK frame: controller=%d controllerHex=0x%s seq=%d device=%s on=%s ageMs=%s body=%s',
					controllerId,
					controllerId.toString(16).padStart(8, '0'),
					seq,
					pending?.deviceId ?? 'unknown',
					pending ? String(pending.on) : 'unknown',
					ageMs !== undefined ? String(ageMs) : 'unknown',
					formatHex(body),
				);

			} else if (type === 0x78 && body.length >= 7) {
				const controllerId = body.readUInt32BE(0);
				const seq = body.readUInt16BE(4);
				const status = body[6];

				const pendingKey = `${controllerId}:${seq}`;
				const pending = this.pendingPowerCommands.get(pendingKey);
				const ageMs = pending ? Date.now() - pending.sentAt : undefined;

				const logFn = this.log.debug;
				const label = pending
					? 'Command status frame'
					: 'ACK frame (non-command)';

				logFn.call(
					this.log,
					'[Cync TCP] %s: controller=%d controllerHex=0x%s seq=%d status=0x%s device=%s on=%s ageMs=%s body=%s packet=%s',
					label,
					controllerId,
					controllerId.toString(16).padStart(8, '0'),
					seq,
					status.toString(16).padStart(2, '0'),
					pending?.deviceId ?? 'unknown',
					pending ? String(pending.on) : 'unknown',
					ageMs !== undefined ? String(ageMs) : 'unknown',
					formatHex(body),
					pending?.packetHex ?? 'unknown',
				);

				if (pending) {
					clearTimeout(pending.confirmationTimer);
					pending.resolve?.(false);
					this.pendingPowerCommands.delete(pendingKey);
				}
				this.handleIncomingFrame(body, type);
			} else {
				this.handleIncomingFrame(body, type);
			}

		}
	}

	// Incoming Frame Handler: routes LAN messages to raw + parsed callbacks
	private handleIncomingFrame(frame: Buffer, type: number): void {
		// Decode only the inner frame; controller and outer sequence are literal.
		// Cync escapes 0x7e as 0x7d 0x5e, including the five-record length byte.
		if ((type === 0x73 || type === 0x83) && frame.length >= 9 && frame[7] === 0x7e && frame[frame.length - 1] === 0x7e) {
			const bytes = [...frame.subarray(0, 8)];
			for (let i = 8; i < frame.length - 1; i++) {
				if (frame[i] === 0x7d && i + 1 < frame.length - 1 && frame[i + 1] === 0x5e) {
					bytes.push(0x7e);
					i++;
				} else {
					bytes.push(frame[i]);
				}
			}
			frame = Buffer.from([...bytes, 0x7e]);
		}

		// Fan out raw frame to higher layers (CyncClient) for debugging
		for (const listener of this.rawFrameListeners) {
			try {
				listener(frame);
			} catch (err) {
				this.log.error(
					'[Cync TCP] raw frame listener threw: %s',
					String(err),
				);
			}
		}

		let payload: unknown = frame;

		// 0x73 or 0x83 with inner subtype 0x52 is a paginated mesh-state response
		// (reply to the request emitted by requestMeshState on connect). The cloud
		// returns the response as 0x83 in practice.

		if (
			(type === 0x73 || type === 0x83) &&
			frame.length >= 14 &&
			frame[13] === 0x52
		) {
			this.parsePaginatedStateResponse(frame);
			return;
		}

		if (type === 0x43) {
			const compactParsed = this.parseCompactStateFrame43(frame);
			if (compactParsed) {
				payload = compactParsed;
				this.emitLanDeviceUpdate(compactParsed);
				this.confirmPendingPowerCommand(compactParsed.deviceId, compactParsed.on, 'compact LAN update');
			} else {
				this.logUnparsedFrame(type, frame, 'compact event/status frame');
			}
		}

		if ((type === 0x73 || type === 0x83) && frame.length >= 14) {
			this.log.debug(
				'[Cync TCP] routed frame type=0x%s innerSubtype=0x%s len=%d',
				type.toString(16).padStart(2, '0'),
				frame[13].toString(16).padStart(2, '0'),
				frame.length,
			);
		}

		if (type === 0x73 || type === 0x83) {
			const lanParsed = this.parseLanSwitchUpdate(frame);

			if (lanParsed && lanParsed.deviceId) {
				payload = lanParsed;

				const rgb = type === 0x83 ? this.tryParseRgbFrom83(frame) : undefined;

				const devId = lanParsed.deviceId;
				const brightnessPct = lanParsed.brightnessPct;

				this.emitLanDeviceUpdate({
					deviceId: devId,
					on: lanParsed.on,
					brightnessPct,
					lastNonZeroBrightnessPct: lanParsed.lastNonZeroBrightnessPct,
					rgb,
				});
				this.confirmPendingPowerCommand(devId, lanParsed.on, 'LAN update');

			} else if (type === 0x83) {
				// Fallback to legacy controller-level parsing only for 0x83
				const parsed = this.parseSwitchStateFrame(frame);
				if (parsed) {
					const deviceId = this.controllerToDevice.get(parsed.controllerId);
					payload = {
						...parsed,
						deviceId,
					};
					if (!deviceId) {
						this.logUnparsedFrame(type, frame, 'legacy switch update without device mapping');
					}
				}
			}
		}

		if (
			payload === frame &&
			type !== 0x18 &&
			type !== 0x43 &&
			type !== 0x78 &&
			type !== 0x7b &&
			type !== 0xab
		) {
			this.logUnparsedFrame(type, frame, 'no parsed device update');
		}

		if (this.deviceUpdateCb) {
			this.deviceUpdateCb(payload);
		} else {
			this.log.debug(
				'[Cync TCP] Dropping device update frame (no subscriber).',
			);
		}
	}
}
