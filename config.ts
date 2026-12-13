import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_FILE_BYTES } from "./bounded-file.ts";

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

// A pipe in place of the config must not block pi during startup or a save.
function readConfigFile(path: string): { raw: unknown; mode: number } {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const info = fstatSync(fd);
		if (!info.isFile()) throw new Error("not a regular file");
		if (info.size > MAX_FILE_BYTES) throw new Error(`config is too large (at most ${MAX_FILE_BYTES} bytes)`);
		// Read only the reported size plus one byte. Never parse a prefix of a changing file before replacing it.
		const bytes = Buffer.alloc(info.size + 1);
		let used = 0;
		while (used < bytes.length) {
			const n = readSync(fd, bytes, used, bytes.length - used, used);
			if (n === 0) break;
			used += n;
		}
		if (used !== info.size) throw new Error("the config changed while it was being read");
		try {
			const text = bytes.toString("utf8", 0, used).replace(/^\uFEFF/, "");
			return { raw: JSON.parse(text), mode: info.mode & 0o777 };
		} catch {
			throw new Error("invalid JSON; fix or remove the file");
		}
	} finally {
		closeSync(fd);
	}
}

export function loadConfig(path: string): PowerModeConfig {
	try {
		return parseConfig(readConfigFile(path).raw);
	} catch {
		return parseConfig(undefined);
	}
}

export type SaveResult = { ok: true } | { ok: false; error: string };

/**
 * Finds the file to replace. A missing path is a new file. An existing config must be a regular file (or a link to
 * one) holding a JSON object, so a broken or unreadable file is reported instead of being overwritten with defaults.
 * Returns the real path and the existing file's mode, if any.
 */
function saveTarget(path: string): { target: string; mode?: number } {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return { target: path };
	const target = info.isSymbolicLink() ? realpathSync(path) : path; // a dangling or looping link throws
	const { raw, mode } = readConfigFile(target);
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("expected a JSON object; fix or remove the file");
	}
	// A rename needs permission on the directory, not the file. Respect a read-only config as well.
	if ((mode & 0o222) === 0) throw new Error("the config is read-only");
	accessSync(target, constants.W_OK);
	return { target, mode };
}

/**
 * Writes the config through a temporary file in the same directory and renames it over the target, so a crash or a
 * full disk leaves the old file whole. Only a temporary file this call created is ever removed. A symlinked config
 * is written through to its target; a dangling link, a non-regular file or an existing file that is not valid JSON
 * is left alone and reported. Never throws: the caller keeps running and tells the user when `ok` is false.
 * `tempName` exists for tests.
 */
export function saveConfig(
	config: PowerModeConfig,
	path: string,
	tempName: (target: string) => string = (target) => `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
): SaveResult {
	let temp: string | undefined; // set only once this call has created the file
	try {
		const { target, mode } = saveTarget(path);
		mkdirSync(dirname(target), { recursive: true });
		const name = tempName(target);
		const body = Buffer.from(`${JSON.stringify({ enabled: config.enabled, shake: config.shake, character: config.character }, null, 2)}\n`, "utf8");
		if (body.length > MAX_FILE_BYTES) throw new Error(`config is too large (at most ${MAX_FILE_BYTES} bytes)`);
		const fd = openSync(name, "wx", mode ?? 0o600);
		temp = name;
		try {
			writeFileSync(fd, body);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(name, target);
		return { ok: true };
	} catch (error) {
		if (temp) {
			try {
				unlinkSync(temp);
			} catch {}
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
