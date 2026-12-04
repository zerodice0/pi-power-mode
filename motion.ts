/** Character animation states and the timing rules that pick one. Pure: time is always passed in. */
export type StateName = "idle" | "dance" | "jump" | "collapse";

/** Frame delays in ms. The last delay of a clip that does not loop may be Infinity: hold that frame. */
export type Clip = { delays: readonly number[]; loop: boolean };
export type Timings = Record<StateName, Clip>;

/** Dancing continues this long after the last keystroke. */
export const TYPING_HOLD_MS = 600;
/** The collapse pose stays this long from the moment of the error. */
export const COLLAPSE_HOLD_MS = 2000;

/** Delays of the built-in dot-map characters (frame counts: idle 2, dance 4, jump 4, collapse 3). */
export const DOTMAP_TIMINGS: Timings = {
	idle: { delays: [500, 500], loop: true },
	dance: { delays: [250, 250, 250, 250], loop: true },
	jump: { delays: [110, 90, 110, 120], loop: false },
	collapse: { delays: [160, 220, Number.POSITIVE_INFINITY], loop: false },
};

export type Pose = {
	state: StateName;
	frame: number;
	/** Absolute time at which the pose changes next, or undefined when it stays as it is until an event. */
	nextChangeAt: number | undefined;
};

/** The idle pose as one fixed frame; other poses are unchanged. */
export function stillIdlePose(pose: Pose): Pose {
	return pose.state === "idle" ? { state: "idle", frame: 0, nextChangeAt: undefined } : pose;
}

function total(clip: Clip): number {
	return clip.delays.reduce((a, b) => a + b, 0);
}

/** Frame shown `elapsed` ms into a clip, and the ms left until the next frame (undefined = never). */
export function frameAt(clip: Clip, elapsed: number): { frame: number; remaining: number | undefined } {
	const length = total(clip);
	let t = Math.max(0, elapsed);
	if (clip.loop && Number.isFinite(length) && length > 0) t %= length;
	let start = 0;
	for (let i = 0; i < clip.delays.length; i++) {
		const end = start + clip.delays[i]!;
		const last = i === clip.delays.length - 1;
		if (t < end || last) {
			if (!Number.isFinite(end)) return { frame: i, remaining: undefined };
			if (last && !clip.loop && t >= end) return { frame: i, remaining: undefined };
			// A one-frame loop never changes.
			if (clip.loop && clip.delays.length === 1) return { frame: 0, remaining: undefined };
			return { frame: i, remaining: end - t };
		}
		start = end;
	}
	return { frame: 0, remaining: undefined };
}

/**
 * Chooses the pose. Priority: collapse (error), jump (response done), dance (typing or the agent working), idle.
 * Collapse and jump play once; dance loops from the moment it starts.
 */
export class CharacterMachine {
	private timings: Timings;
	private epoch: number;
	private working = false;
	private typingUntil = Number.NEGATIVE_INFINITY;
	private danceStart = 0;
	private jumpStart = Number.NEGATIVE_INFINITY;
	private collapseStart = Number.NEGATIVE_INFINITY;

	constructor(timings: Timings, now: number) {
		this.timings = timings;
		this.epoch = now;
	}

	/** Swap the clips (a different character). Running one-shot animations are dropped. */
	setTimings(timings: Timings, now: number): void {
		this.timings = timings;
		this.epoch = now;
		this.jumpStart = Number.NEGATIVE_INFINITY;
		this.collapseStart = Number.NEGATIVE_INFINITY;
	}

	private danceActive(now: number): boolean {
		return this.working || now < this.typingUntil;
	}

	typed(now: number): void {
		if (!this.danceActive(now)) this.danceStart = now;
		this.typingUntil = now + TYPING_HOLD_MS;
	}

	setWorking(on: boolean, now: number): void {
		if (on && !this.danceActive(now)) this.danceStart = now;
		this.working = on;
	}

	/** One jump. Ignored while the collapse pose is held, so an error stays visible. */
	jump(now: number): void {
		if (now - this.collapseStart < COLLAPSE_HOLD_MS) return;
		this.jumpStart = now;
	}

	collapse(now: number): void {
		this.collapseStart = now;
		this.jumpStart = Number.NEGATIVE_INFINITY;
	}

	at(now: number): Pose {
		const earliest = (...times: (number | undefined)[]): number | undefined => {
			const finite = times.filter((t): t is number => t !== undefined && Number.isFinite(t));
			return finite.length > 0 ? Math.min(...finite) : undefined;
		};
		const collapseElapsed = now - this.collapseStart;
		if (collapseElapsed >= 0 && collapseElapsed < COLLAPSE_HOLD_MS) {
			const { frame, remaining } = frameAt(this.timings.collapse, collapseElapsed);
			return {
				state: "collapse",
				frame,
				nextChangeAt: earliest(remaining === undefined ? undefined : now + remaining, this.collapseStart + COLLAPSE_HOLD_MS),
			};
		}
		const jumpElapsed = now - this.jumpStart;
		if (jumpElapsed >= 0 && jumpElapsed < total(this.timings.jump)) {
			const { frame, remaining } = frameAt(this.timings.jump, jumpElapsed);
			return {
				state: "jump",
				frame,
				nextChangeAt: earliest(remaining === undefined ? undefined : now + remaining, this.jumpStart + total(this.timings.jump)),
			};
		}
		if (this.danceActive(now)) {
			const { frame, remaining } = frameAt(this.timings.dance, now - this.danceStart);
			return {
				state: "dance",
				frame,
				nextChangeAt: earliest(remaining === undefined ? undefined : now + remaining, this.working ? undefined : this.typingUntil),
			};
		}
		const { frame, remaining } = frameAt(this.timings.idle, now - this.epoch);
		return { state: "idle", frame, nextChangeAt: remaining === undefined ? undefined : now + remaining };
	}
}
