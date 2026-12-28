/** Volatile ownership only: never changes or cancels transport work. */
type BrightnessState = { brightness?: number; lastNonZeroBrightness?: number };
type Observation = { brightnessPct?: number; lastNonZeroBrightnessPct?: number };
type Owner = {
	token: symbol;
	requested: number;
	observed: BrightnessState;
	brightnessSeen: boolean;
	lastNonZeroSeen: boolean;
	publish: (brightness: number) => void;
	timer: ReturnType<typeof setTimeout>;
};
const owners = new WeakMap<BrightnessState, Owner>();
const OWNERSHIP_LIMIT_MS = 30_000;

function normalize(update: Observation): Observation {
	return {
		brightnessPct: typeof update.brightnessPct === 'number' && Number.isFinite(update.brightnessPct)
			? Math.max(0, Math.min(100, Math.round(update.brightnessPct))) : undefined,
		lastNonZeroBrightnessPct: typeof update.lastNonZeroBrightnessPct === 'number' && Number.isFinite(update.lastNonZeroBrightnessPct)
			? Math.max(1, Math.min(100, Math.round(update.lastNonZeroBrightnessPct))) : undefined,
	};
}

function apply(state: BrightnessState, update: Observation): number | undefined {
	if (update.lastNonZeroBrightnessPct !== undefined) {
		state.lastNonZeroBrightness = update.lastNonZeroBrightnessPct;
	}
	if (update.brightnessPct === undefined) {
		return;
	}
	state.brightness = update.brightnessPct;
	if (update.brightnessPct > 0) {
		state.lastNonZeroBrightness = update.brightnessPct;
	}
	return update.brightnessPct > 0 ? update.brightnessPct : state.lastNonZeroBrightness;
}

function end(state: BrightnessState, token: symbol, commitObservation: boolean): void {
	const owner = owners.get(state);
	if (!owner || owner.token !== token) {
		return;
	}
	owners.delete(state);
	clearTimeout(owner.timer);
	if (!commitObservation) {
		return;
	}
	// Copy the folded observation, preserving the order of partial reports.
	if (owner.lastNonZeroSeen) {
		state.lastNonZeroBrightness = owner.observed.lastNonZeroBrightness;
	}
	if (owner.brightnessSeen) {
		state.brightness = owner.observed.brightness;
		const value = (state.brightness ?? 0) > 0 ? state.brightness : state.lastNonZeroBrightness;
		if (value !== undefined) {
			owner.publish(value);
		}
	}
}

export function beginBrightnessOwnership(state: BrightnessState, requested: number, publish: Owner['publish']): symbol {
	const previous = owners.get(state);
	if (previous) {
		end(state, previous.token, false);
	}
	const token = Symbol('brightness request');
	owners.set(state, {
		token, requested, publish,
		observed: previous?.observed ?? { brightness: state.brightness, lastNonZeroBrightness: state.lastNonZeroBrightness },
		brightnessSeen: previous?.brightnessSeen ?? false,
		lastNonZeroSeen: previous?.lastNonZeroSeen ?? false,
		timer: setTimeout(() => end(state, token, true), OWNERSHIP_LIMIT_MS),
	});
	return token;
}

export function requestedBrightness(state: BrightnessState): number | undefined {
	return owners.get(state)?.requested;
}

export function finishBrightnessOwnership(state: BrightnessState, token: symbol | undefined): void {
	if (token !== undefined) {
		end(state, token, true);
	}
}

export function cancelBrightnessOwnership(state: BrightnessState): void {
	const owner = owners.get(state);
	if (owner) {
		// Local OFF/zero owns the new state; do not reapply older held observations.
		end(state, owner.token, false);
	}
}

export function invalidateBrightnessOwnership(state: BrightnessState): void {
	const owner = owners.get(state);
	if (owner) {
		end(state, owner.token, true);
	}
}

/** Returns the normal HomeKit brightness publication, or holds it while owned. */
export function observeBrightness(state: BrightnessState, input: Observation): number | undefined {
	const update = normalize(input);
	const owner = owners.get(state);
	if (!owner) {
		return apply(state, update);
	}
	apply(owner.observed, update);
	owner.brightnessSeen ||= update.brightnessPct !== undefined;
	owner.lastNonZeroSeen ||= update.lastNonZeroBrightnessPct !== undefined || (update.brightnessPct ?? 0) > 0;
}
