import type { CharacterController } from "./character-controller.ts";

type Message = { role: string; stopReason?: string };
type End = { messages: readonly Message[]; willContinue?: boolean; awaitingAsyncWork?: boolean };

/** One visible response can span several omp agent loops. */
export class OmpRun {
	private state: "idle" | "working" | "failed" | "aborted" = "idle";
	private readonly controller: CharacterController;

	constructor(controller: CharacterController) {
		this.controller = controller;
	}

	start() {
		if (this.state !== "idle") return;
		this.state = "working";
		this.controller.setWorking(true);
	}

	turn(message: Message) {
		if (this.state === "idle" || message.role !== "assistant") return;
		if (message.stopReason === "error" && this.state !== "failed") {
			this.state = "failed";
			this.controller.collapse();
		} else if (message.stopReason === "aborted") this.state = "aborted";
	}

	end(event: End) {
		if (this.state === "idle" || event.willContinue || event.awaitingAsyncWork) return;
		// This is the entire session. A previous assistant message may belong to another run.
		const last = event.messages.at(-1);
		if (last) this.turn(last);
		const completed = this.state === "working" && last?.role === "assistant" && last.stopReason === "stop";
		this.reset();
		if (completed) this.controller.jump();
	}

	reset() {
		this.state = "idle";
		this.controller.setWorking(false);
	}
}
