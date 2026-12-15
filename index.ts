import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { configPath } from "./config.ts";
import { PowerEditor, live } from "./editor.ts";
import { powerMode } from "./power-mode.ts";

export default function (pi: ExtensionAPI) {
	const mode = powerMode<ExtensionContext>(configPath(getAgentDir()), apply);
	const { controller, config } = mode;
	function apply(ctx: ExtensionContext) {
		for (const editor of live) editor.stop();
		controller.stop();
		ctx.ui.setEditorComponent(config.enabled ? (tui, theme, kb) => new PowerEditor(tui, theme, kb, () => config.shake, controller) : undefined);
	}
	pi.registerCommand("powermode", mode.command);
	pi.on("session_start", (_event, ctx) => mode.start(ctx));
	pi.on("session_shutdown", () => {
		for (const editor of live) editor.stop();
		mode.stop();
	});
	let errorInRun = false;
	pi.on("agent_start", () => {
		errorInRun = false;
		controller.setWorking(true);
	});
	pi.on("turn_end", (event) => {
		if (event.outcome !== "error") return;
		errorInRun = true;
		controller.collapse();
	});
	// Tool-calling turns are not the end of a response.
	pi.on("agent_settled", (event) => {
		controller.setWorking(false);
		if (!event.aborted && !errorInRun) controller.jump();
	});
}
