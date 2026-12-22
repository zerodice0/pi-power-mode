import type { Character } from "./character.ts";
import { CharacterMachine, type Pose, type StateSpan, stillIdlePose } from "./motion.ts";

/**
 * Shared between the extension's event handlers and the editor. It owns the animation state and one timer that
 * asks for a render when the pose changes; the editor reads the pose while it renders.
 */
export class CharacterController {
	/** Undefined while the character is off. */
	character: Character | undefined;
	/** True while the last render drew the character; events and timers only ask for renders then. */
	visible = false;
	/** Changes whenever the character does, so cached pictures can be dropped. */
	generation = 0;
	private machine: CharacterMachine;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** The `nextChangeAt` the running timer was set for. */
	private timerDueAt: number | undefined;
	private request: (() => void) | undefined;
	private readonly now: () => number;

	constructor(character: Character | undefined, now: () => number = Date.now) {
		this.character = character;
		this.now = now;
		this.machine = new CharacterMachine((character ?? EMPTY).timings, now());
	}

	setCharacter(character: Character | undefined): void {
		this.character = character;
		this.generation++;
		this.machine.setTimings((character ?? EMPTY).timings, this.now());
		this.wake();
	}

	typed(): void {
		this.machine.typed(this.now());
		this.wake();
	}

	/** The paint already in progress will present the changed state. */
	typedInPaint(now: number): void {
		this.machine.typed(now);
	}

	setWorking(on: boolean): void {
		this.machine.setWorking(on, this.now());
		this.wake();
	}

	jump(): void {
		this.machine.jump(this.now());
		this.wake();
	}

	collapse(): void {
		this.machine.collapse(this.now());
		this.wake();
	}

	/**
	 * The current pose. With `stillIdle` the idle clip is one fixed frame that never asks for a render (fullscreen
	 * pi repaints the whole screen whenever an image row changes, so a moving idle would repaint it all the time).
	 */
	peek(stillIdle = false): Pose {
		const pose = this.machine.at(this.now());
		return stillIdle ? stillIdlePose(pose) : pose;
	}

	/** The current state and when it ends, for playback that does not repaint individual frames. */
	peekState(span?: StateSpan, now = this.now()): StateSpan {
		return this.machine.stateAt(now, span);
	}

	/** The editor drew `pose`: remember it is on screen and schedule the render for the next change. */
	shown(pose: Pose, requestRender: () => void): void {
		this.request = requestRender;
		this.visible = true;
		this.arm(pose.nextChangeAt);
	}

	/** The editor did not draw the character (no room, other path): events and timers stop asking for renders. */
	hidden(): void {
		this.visible = false;
		this.disarm();
	}

	/** Pose for this render, scheduling the next render. Shorthand for `peek` and `shown`. */
	poseFor(requestRender: () => void, stillIdle = false): Pose {
		const pose = this.peek(stillIdle);
		this.shown(pose, requestRender);
		return pose;
	}

	/** Particle ticks and key presses render far more often than the pose changes, so a timer for the same moment stays. */
	private arm(dueAt: number | undefined): void {
		if (dueAt === undefined || !this.visible) {
			this.disarm();
			return;
		}
		if (this.timer && this.timerDueAt === dueAt) return;
		this.disarm();
		this.timerDueAt = dueAt;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.timerDueAt = undefined;
			this.request?.();
		}, Math.max(1, dueAt - this.now()));
	}

	private disarm(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.timerDueAt = undefined;
	}

	private wake(): void {
		if (this.visible) this.request?.();
	}

	stop(): void {
		this.disarm();
		this.request = undefined;
		this.visible = false;
	}
}

const EMPTY = { timings: { idle: { delays: [Number.POSITIVE_INFINITY], loop: false }, dance: { delays: [Number.POSITIVE_INFINITY], loop: false }, jump: { delays: [1], loop: false }, collapse: { delays: [1], loop: false } } };
