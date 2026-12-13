/**
 * Power Mode: typing or deleting in the input box makes particles fly from the cursor, and a small dot-art
 * character dances above the box. Effects stay inside the editor and the lines above it. With kitty graphics the
 * particles are pixel dots (transparent PNG under the text) and the character is shown; otherwise the particles are
 * characters and the character is hidden.
 *
 * /powermode on|off|status        toggle the effect (saved in power-mode.json in pi's agent directory)
 * /powermode shake on|off         shake the editor's top and bottom border sideways while typing (default off)
 * /powermode character <name>     kidori (default), bun, boxbot or jelly
 * /powermode character <file>     a GIF, APNG, WebP or PNG image of your own
 * /powermode character default|off
 * PI_POWERMODE_RENDER=char|kitty  force the render path
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { CharacterController } from "./character-controller.ts";
import { BUILTIN_NAMES, type Character, builtinCharacter, customCharacter, isBuiltinName } from "./character.ts";
import { CHARACTER_OFF, DEFAULT_CHARACTER_NAME, configPath, loadConfig, saveConfig } from "./config.ts";
import { loadImageFile } from "./custom-image.ts";
import { PowerEditor, live } from "./editor.ts";
import { Latest, safeText } from "./safe-text.ts";

const USAGE = "Usage: /powermode [on|off|status] | /powermode shake [on|off] | /powermode character [kidori|bun|boxbot|jelly|default|off|<image file>]";

function expandPath(input: string, cwd: string): string {
	const home = input === "~" || input.startsWith("~/") ? homedir() + input.slice(1) : input;
	return isAbsolute(home) ? home : resolve(cwd, home);
}

/** Turns a config value into a character. Undefined means the character is off. Throws when an image cannot be read. */
async function resolveCharacter(value: string, signal?: AbortSignal): Promise<Character | undefined> {
	if (value === CHARACTER_OFF) return undefined;
	if (isBuiltinName(value)) return builtinCharacter(value);
	return customCharacter(value, await loadImageFile(value, signal));
}

export default function (pi: ExtensionAPI) {
	const path = configPath(getAgentDir());
	const config = loadConfig(path);
	const controller = new CharacterController(
		config.character === CHARACTER_OFF ? undefined : builtinCharacter(isBuiltinName(config.character) ? config.character : DEFAULT_CHARACTER_NAME),
	);
	// A run that hit an error ends in collapse, not in the jump for a finished response.
	let errorInRun = false;
	const describe = () => `Power Mode: ${config.enabled ? "on" : "off"}, shake: ${config.shake ? "on" : "off"}, character: ${safeText(config.character)}`;

	const apply = (ctx: { ui: { setEditorComponent: (f: any) => void } }) => {
		for (const editor of live) editor.stop();
		controller.stop();
		ctx.ui.setEditorComponent(
			config.enabled ? (tui: any, theme: any, kb: any) => new PowerEditor(tui, theme, kb, () => config.shake, controller) : undefined,
		);
	};

	// Taken by every image load and /powermode character, and invalidated on shutdown, so a slow image read cannot
	// overwrite a newer choice or notify through a session that has ended. Its signal also stops the read and the
	// decode of the image that was replaced.
	const characterChoice = new Latest();
	// A failed save never stops Power Mode; the user is told once per command and the setting stays in memory.
	const saveAndReport = (ctx: ExtensionContext) => {
		const result = saveConfig(config, path);
		if (result.ok) ctx.ui.notify(describe(), "info");
		else ctx.ui.notify(`${describe()} (not saved to ${safeText(path)}: ${safeText(result.error)})`, "warning");
	};

	pi.on("session_start", (_event, ctx) => {
		if (config.enabled) apply(ctx);
		// A custom image is read in the background (even while Power Mode is off, so turning it on later shows it);
		// the default character shows until it is ready.
		if (config.character !== CHARACTER_OFF && !isBuiltinName(config.character)) {
			const choice = characterChoice.next();
			resolveCharacter(config.character, choice).then(
				(character) => {
					if (characterChoice.isCurrent(choice)) controller.setCharacter(character);
				},
				(error) => {
					if (characterChoice.isCurrent(choice)) ctx.ui.notify(`Power Mode: ${safeText(error)}; showing ${DEFAULT_CHARACTER_NAME}`, "warning");
				},
			);
		} else {
			characterChoice.invalidate();
		}
	});

	pi.on("session_shutdown", () => {
		characterChoice.invalidate();
		for (const editor of live) editor.stop();
		controller.stop();
	});

	pi.on("agent_start", () => {
		errorInRun = false;
		controller.setWorking(true);
	});

	pi.on("turn_end", (event) => {
		if (event.outcome !== "error") return;
		errorInRun = true;
		controller.collapse();
	});

	// agent_settled is the final end of a run; turn_end also fires for every tool-calling turn in between.
	pi.on("agent_settled", (event) => {
		controller.setWorking(false);
		if (!event.aborted && !errorInRun) controller.jump();
	});

	pi.registerCommand("powermode", {
		description: "Power Mode (particles and a dancing character while typing): on | off | status | shake on|off | character <name|file>",
		getArgumentCompletions: (prefix) => {
			const words = prefix.split(/\s+/);
			if (words.length > 1) {
				const options = words[0] === "shake" ? ["on", "off"] : words[0] === "character" ? [...BUILTIN_NAMES, "default", "off"] : undefined;
				if (!options) return null;
				return options.filter((s) => s.startsWith(words[1]!)).map((s) => ({ value: `${words[0]} ${s}`, label: s }));
			}
			return ["on", "off", "status", "shake", "character"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [cmd = "", value] = trimmed.split(/\s+/);
			if (cmd === "status") {
				ctx.ui.notify(describe(), "info");
				return;
			}
			if (cmd === "character") {
				const choice = trimmed.slice("character".length).trim();
				if (choice === "") {
					ctx.ui.notify(describe(), "info");
					return;
				}
				const wanted = choice === "default" ? DEFAULT_CHARACTER_NAME : choice === CHARACTER_OFF || isBuiltinName(choice) ? choice : expandPath(choice, ctx.cwd);
				const ticket = characterChoice.next();
				try {
					const character = await resolveCharacter(wanted, ticket);
					if (!characterChoice.isCurrent(ticket)) return;
					controller.setCharacter(character);
					config.character = wanted;
				} catch (error) {
					if (!characterChoice.isCurrent(ticket)) return;
					ctx.ui.notify(`Power Mode: ${safeText(error)}; back to ${DEFAULT_CHARACTER_NAME}`, "warning");
					controller.setCharacter(builtinCharacter(DEFAULT_CHARACTER_NAME));
					config.character = DEFAULT_CHARACTER_NAME;
				}
				saveAndReport(ctx);
				return;
			}
			if (cmd === "shake") {
				if (value !== undefined && value !== "on" && value !== "off") {
					ctx.ui.notify(USAGE, "warning");
					return;
				}
				config.shake = value === undefined ? !config.shake : value === "on";
				saveAndReport(ctx);
				return;
			}
			if (cmd !== "" && cmd !== "on" && cmd !== "off") {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			config.enabled = cmd === "on" ? true : cmd === "off" ? false : !config.enabled;
			apply(ctx);
			saveAndReport(ctx);
		},
	});
}
