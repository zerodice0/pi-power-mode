import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type PowerModeConfig = {
	/** Particles while typing. Default on. */
	enabled: boolean;
};

/** `PI_POWERMODE_CONFIG` overrides the path (used by tests and trial runs). */
export function configPath(): string {
	return process.env.PI_POWERMODE_CONFIG || join(homedir(), ".pi", "agent", "power-mode.json");
}

/** A missing or malformed field falls back to the default: enabled unless `false`. */
export function parseConfig(raw: unknown): PowerModeConfig {
	const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	return { enabled: obj.enabled !== false };
}

export function loadConfig(path = configPath()): PowerModeConfig {
	try {
		return parseConfig(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return parseConfig(undefined);
	}
}

export function saveConfig(config: PowerModeConfig, path = configPath()): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ enabled: config.enabled }, null, 2)}\n`);
	} catch {}
}
