import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { powerMode } from "./power-mode.ts";
import { attachEffects } from "./omp-render.ts";
import { OmpRun } from "./omp-run.ts";
import { SHAKE_MARGIN } from "./shake.ts";

export default function (omp: ExtensionAPI) {
	let effects: { detach(): void; repaint(): void } | undefined;
	let composer: ExtensionContext["ui"]["composer"];
	let ruled = false;
	const path = process.env.OMP_POWERMODE_CONFIG || join(getAgentDir(), "power-mode.json");
	const mode = powerMode<ExtensionContext>(path, apply, updateShape, () => effects?.repaint());
	const { controller, config } = mode;
	const run = new OmpRun(controller);

	function updateShape() {
		if (!composer || ruled === config.shake) return;
		ruled = config.shake;
		if (ruled) composer.setShape("pi", SHAKE_MARGIN);
		else composer.setShape(undefined);
	}

	function remove() {
		effects?.detach();
		effects = undefined;
		if (ruled) composer?.setShape(undefined);
		ruled = false;
		composer = undefined;
	}

	function apply(ctx: ExtensionContext) {
		remove();
		if (!config.enabled || ctx.mode !== "tui" || !ctx.ui.composer) return;
		composer = ctx.ui.composer;
		effects = attachEffects(controller, config, composer);
		updateShape();
	}

	omp.registerCommand("powermode", mode.command);
	omp.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") mode.start(ctx);
	});
	omp.on("session_switch", (_event, ctx) => {
		run.reset();
		if (ctx.mode === "tui") apply(ctx);
	});
	omp.on("session_shutdown", () => {
		remove();
		mode.stop();
	});
	omp.on("agent_start", () => run.start());
	omp.on("turn_end", ({ message }) => run.turn(message));
	omp.on("agent_end", event => run.end(event));
}
