/**
 * Power Mode: typing or deleting in the input box makes particles fly from the cursor.
 * Effects stay inside the editor and the row above it. With kitty graphics the particles are pixel dots
 * (transparent PNG under the text), otherwise characters.
 *
 * /powermode on|off|status        toggle the effect (saved in power-mode.json in pi's agent directory)
 * /powermode shake on|off         shake the editor's top and bottom border sideways while typing (default off)
 * PI_POWERMODE_RENDER=char|kitty  force the render path
 */
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig, saveConfig } from "./config.ts";
import { PowerEditor, live } from "./editor.ts";

const USAGE = "Usage: /powermode [on|off|status] | /powermode shake [on|off]";

export default function (pi: ExtensionAPI) {
	const path = configPath(getAgentDir());
	const config = loadConfig(path);
	const describe = () => `Power Mode: ${config.enabled ? "on" : "off"}, shake: ${config.shake ? "on" : "off"}`;

	const apply = (ctx: { ui: { setEditorComponent: (f: any) => void } }) => {
		for (const editor of live) editor.stop();
		ctx.ui.setEditorComponent(
			config.enabled ? (tui: any, theme: any, kb: any) => new PowerEditor(tui, theme, kb, () => config.shake) : undefined,
		);
	};

	pi.on("session_start", (_event, ctx) => {
		if (config.enabled) apply(ctx);
	});

	pi.on("session_shutdown", () => {
		for (const editor of live) editor.stop();
	});

	pi.registerCommand("powermode", {
		description: "Power Mode (particles while typing): on | off | status | shake on|off",
		getArgumentCompletions: (prefix) => {
			const words = prefix.split(/\s+/);
			if (words.length > 1) {
				if (words[0] !== "shake") return null;
				return ["on", "off"].filter((s) => s.startsWith(words[1]!)).map((s) => ({ value: `shake ${s}`, label: s }));
			}
			return ["on", "off", "status", "shake"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		},
		handler: async (args, ctx) => {
			const [cmd = "", value] = args.trim().split(/\s+/);
			if (cmd === "status") {
				ctx.ui.notify(describe(), "info");
				return;
			}
			if (cmd === "shake") {
				if (value !== undefined && value !== "on" && value !== "off") {
					ctx.ui.notify(USAGE, "warning");
					return;
				}
				config.shake = value === undefined ? !config.shake : value === "on";
				saveConfig(config, path);
				ctx.ui.notify(describe(), "info");
				return;
			}
			if (cmd !== "" && cmd !== "on" && cmd !== "off") {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			config.enabled = cmd === "on" ? true : cmd === "off" ? false : !config.enabled;
			saveConfig(config, path);
			apply(ctx);
			ctx.ui.notify(describe(), "info");
		},
	});
}
