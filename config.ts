import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The character shown when none is chosen. Kept here so the config module needs nothing from pi. */
export const DEFAULT_CHARACTER_NAME = "kidori";
/** Config value that turns only the character off. */
export const CHARACTER_OFF = "off";

export type PowerModeConfig = {
	/** Particles while typing. Default on. */
	enabled: boolean;
	/** Shake the editor's top and bottom border sideways while typing. Default off. */
	shake: boolean;
	/** A built-in character name, `off`, or the absolute path of an image file. Default `kidori`. */
	character: string;
};

/** `power-mode.json` in pi's agent directory; `PI_POWERMODE_CONFIG` overrides the path (tests and trial runs). */
export function configPath(agentDir: string): string {
	return process.env.PI_POWERMODE_CONFIG || join(agentDir, "power-mode.json");
}

/** Missing or malformed fields fall back to the defaults: enabled unless `false`, shake only when `true`, character `kidori`. */
export function parseConfig(raw: unknown): PowerModeConfig {
	const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const character = typeof obj.character === "string" && obj.character.trim() !== "" ? obj.character.trim() : DEFAULT_CHARACTER_NAME;
	return { enabled: obj.enabled !== false, shake: obj.shake === true, character };
}

export function loadConfig(path: string): PowerModeConfig {
	try {
		return parseConfig(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return parseConfig(undefined);
	}
}

export function saveConfig(config: PowerModeConfig, path: string): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ enabled: config.enabled, shake: config.shake, character: config.character }, null, 2)}\n`);
	} catch {}
}
