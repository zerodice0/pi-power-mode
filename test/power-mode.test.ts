import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configPath, loadConfig, parseConfig, saveConfig } from "../config.ts";
import { SHAKE_MARGIN, SHAKE_PATTERN, shakeInnerWidth, shakeRows, shakeSequence } from "../shake.ts";

test("parseConfig defaults: enabled on, shake off, character kidori", () => {
	assert.deepEqual(parseConfig(undefined), { enabled: true, shake: false, character: "kidori" });
	assert.deepEqual(parseConfig({}), { enabled: true, shake: false, character: "kidori" });
	assert.deepEqual(parseConfig({ enabled: false, shake: true, character: "kidori" }), { enabled: false, shake: true, character: "kidori" });
	assert.deepEqual(parseConfig({ enabled: "no", shake: "yes" }), { enabled: true, shake: false, character: "kidori" });
	assert.deepEqual(parseConfig("junk"), { enabled: true, shake: false, character: "kidori" });
});

test("parseConfig keeps a saved character and ignores an empty or non-string one", () => {
	assert.equal(parseConfig({ character: "jelly" }).character, "jelly");
	assert.equal(parseConfig({ character: "off" }).character, "off");
	assert.equal(parseConfig({ character: "/home/me/dance.gif" }).character, "/home/me/dance.gif");
	assert.equal(parseConfig({ character: "  " }).character, "kidori");
	assert.equal(parseConfig({ character: 7 }).character, "kidori");
});

test("an old config file without shake or character keeps shake off and the default character", () => {
	const dir = mkdtempSync(join(tmpdir(), "pm-"));
	const file = join(dir, "power-mode.json");
	writeFileSync(file, '{ "enabled": false }\n');
	assert.deepEqual(loadConfig(file), { enabled: false, shake: false, character: "kidori" });
});

test("loadConfig falls back to defaults for a missing or broken file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pm-"));
	assert.deepEqual(loadConfig(join(dir, "none.json")), { enabled: true, shake: false, character: "kidori" });
	writeFileSync(join(dir, "bad.json"), "{");
	assert.deepEqual(loadConfig(join(dir, "bad.json")), { enabled: true, shake: false, character: "kidori" });
});

test("saveConfig round-trips and creates the directory", () => {
	const file = join(mkdtempSync(join(tmpdir(), "pm-")), "a", "b", "power-mode.json");
	saveConfig({ enabled: true, shake: true, character: "bun" }, file);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: true, shake: true, character: "bun" });
	assert.deepEqual(loadConfig(file), { enabled: true, shake: true, character: "bun" });
});

test("the shake pattern moves at most two cells for four frames", () => {
	assert.equal(SHAKE_PATTERN.length, 4);
	assert.ok(SHAKE_PATTERN.every((o) => Math.abs(o) <= SHAKE_MARGIN));
	assert.deepEqual(shakeSequence(-1), SHAKE_PATTERN.map((o) => -o));
});

test("shakeRows moves only the border rows and never past the outer width", () => {
	const width = 40;
	const inner = shakeInnerWidth(width);
	assert.equal(inner, width - 2 * SHAKE_MARGIN);
	const rows = ["-".repeat(inner), "text".padEnd(inner), "-".repeat(inner), "menu".padEnd(inner)];
	for (const offset of [2, -2, 1, -1, 0]) {
		const out = shakeRows(rows, new Set([0, 2]), offset);
		assert.equal(out[1], "  text".padEnd(inner + SHAKE_MARGIN));
		assert.equal(out[3], "  menu".padEnd(inner + SHAKE_MARGIN));
		assert.equal(out[0].indexOf("-"), SHAKE_MARGIN + offset);
		assert.equal(out[2].indexOf("-"), SHAKE_MARGIN + offset);
		assert.ok(out.every((r) => r.length <= width));
	}
});

test("a narrow terminal is not narrowed further", () => {
	assert.equal(shakeInnerWidth(8), 8);
});

test("configPath lives in the agent directory unless PI_POWERMODE_CONFIG overrides it", () => {
	const saved = process.env.PI_POWERMODE_CONFIG;
	try {
		delete process.env.PI_POWERMODE_CONFIG;
		assert.equal(configPath("/agent"), join("/agent", "power-mode.json"));
		process.env.PI_POWERMODE_CONFIG = "/tmp/x.json";
		assert.equal(configPath("/agent"), "/tmp/x.json");
	} finally {
		if (saved === undefined) delete process.env.PI_POWERMODE_CONFIG;
		else process.env.PI_POWERMODE_CONFIG = saved;
	}
});
