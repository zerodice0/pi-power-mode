import type { Character } from "./character.ts";
import { CharacterMachine, type Pose } from "./motion.ts";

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

	/** Called by the editor on every render: returns the current pose and schedules the render for the next change. */
	poseFor(requestRender: () => void): Pose {
		this.request = requestRender;
		const now = this.now();
		const pose = this.machine.at(now);
		this.arm(pose.nextChangeAt === undefined ? undefined : Math.max(1, pose.nextChangeAt - now));
		return pose;
	}

	private arm(delay: number | undefined): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		if (delay === undefined || !this.visible) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.request?.();
		}, delay);
	}

	private wake(): void {
		if (this.visible) this.request?.();
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.request = undefined;
		this.visible = false;
	}
}

const EMPTY = { timings: { idle: { delays: [Number.POSITIVE_INFINITY], loop: false }, dance: { delays: [Number.POSITIVE_INFINITY], loop: false }, jump: { delays: [1], loop: false }, collapse: { delays: [1], loop: false } } };
