/**
 * Power Mode: typing or deleting in the input box makes particles fly from the cursor.
 * Effects stay inside the editor and the row above it. With kitty graphics the particles are pixel dots
 * (transparent PNG under the text), otherwise characters.
 *
 * /powermode on|off|status        toggle the effect (saved in ~/.pi/agent/power-mode.json)
 * PI_POWERMODE_RENDER=char|kitty  force the render path
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, saveConfig } from "./config.ts";
import { PowerEditor, live } from "./editor.ts";

export default function (pi: ExtensionAPI) {
	const config = loadConfig();

	const apply = (ctx: { ui: { setEditorComponent: (f: any) => void } }) => {
		for (const editor of live) editor.stop();
		ctx.ui.setEditorComponent(config.enabled ? (tui: any, theme: any, kb: any) => new PowerEditor(tui, theme, kb) : undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		if (config.enabled) apply(ctx);
	});

	pi.on("session_shutdown", () => {
		for (const editor of live) editor.stop();
	});

	pi.registerCommand("powermode", {
		description: "Toggle Power Mode (particles while typing): on | off | status",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "status") {
				ctx.ui.notify(`Power Mode: ${config.enabled ? "on" : "off"}`, "info");
				return;
			}
			config.enabled = arg === "on" ? true : arg === "off" ? false : !config.enabled;
			saveConfig(config);
			apply(ctx);
			ctx.ui.notify(`Power Mode: ${config.enabled ? "on" : "off"}`, "info");
		},
	});
}
