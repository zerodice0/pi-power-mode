import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_FILE_BYTES } from "../bounded-file.ts";
import { configPath, loadConfig, parseConfig, saveConfig } from "../config.ts";
import { Latest, safeText } from "../safe-text.ts";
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

const saveRoot = mkdtempSync(join(tmpdir(), "pm-config-"));
after(() => rmSync(saveRoot, { recursive: true, force: true }));

test("an oversized config is rejected before parsing and left intact on save", () => {
	const dir = mkdtempSync(join(saveRoot, "oversize-"));
	const file = join(dir, "power-mode.json");
	writeFileSync(file, '{"enabled":false}');
	truncateSync(file, MAX_FILE_BYTES + 1);
	assert.deepEqual(loadConfig(file), parseConfig(undefined));
	const result = saveConfig(parseConfig(undefined), file);
	assert.ok(!result.ok && /too large/.test(result.error));
	assert.equal(statSync(file).size, MAX_FILE_BYTES + 1);
	assert.deepEqual(readdirSync(dir), ["power-mode.json"]);
});

test("saveConfig reports success and leaves no temporary file", () => {
	const dir = mkdtempSync(join(saveRoot, "success-"));
	const file = join(dir, "power-mode.json");
	assert.deepEqual(saveConfig({ enabled: false, shake: true, character: "bun" }, file), { ok: true });
	assert.deepEqual(readdirSync(dir), ["power-mode.json"]);
});

test("saveConfig keeps the old file whole and reports the error when it cannot write", () => {
	const dir = mkdtempSync(join(saveRoot, "failure-"));
	const file = join(dir, "power-mode.json");
	saveConfig({ enabled: true, shake: false, character: "kidori" }, file);
	const before = readFileSync(file, "utf8");
	// A path whose parent is a regular file cannot be created.
	const blocked = saveConfig({ enabled: false, shake: true, character: "bun" }, join(file, "nested", "power-mode.json"));
	assert.equal(blocked.ok, false);
	assert.ok(!blocked.ok && blocked.error.length > 0);
	assert.equal(readFileSync(file, "utf8"), before);
	// A directory in place of the config must not be replaced.
	const asDir = join(dir, "as-dir");
	mkdirSync(join(asDir, "child"), { recursive: true });
	assert.equal(saveConfig({ enabled: true, shake: true, character: "bun" }, asDir).ok, false);
	assert.deepEqual(readdirSync(dir).sort(), ["as-dir", "power-mode.json"]);
});

test("a read-only config can be loaded but not replaced, including through a symlink", () => {
	const dir = mkdtempSync(join(saveRoot, "readonly-"));
	const file = join(dir, "real.json");
	const link = join(dir, "link.json");
	const body = '{"character":"jelly"}';
	writeFileSync(file, body);
	symlinkSync(file, link);
	chmodSync(file, 0o400);
	try {
		for (const path of [file, link]) {
			assert.equal(loadConfig(path).character, "jelly");
			assert.equal(saveConfig(parseConfig({}), path).ok, false);
			assert.equal(readFileSync(file, "utf8"), body);
		}
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.deepEqual(readdirSync(dir).sort(), ["link.json", "real.json"]);
	} finally {
		chmodSync(file, 0o600);
	}
});

test("a UTF-8 BOM does not prevent loading or saving a valid config", () => {
	const file = join(saveRoot, "bom.json");
	writeFileSync(file, '\uFEFF{"enabled":false}');
	const original = loadConfig(file);
	assert.equal(original.enabled, false);
	const updated = { ...original, shake: true };
	assert.deepEqual(saveConfig(updated, file), { ok: true });
	assert.deepEqual(loadConfig(file), updated);
});

test("saveConfig writes through a symlinked config file", () => {
	const dir = mkdtempSync(join(saveRoot, "link-"));
	const real = join(dir, "real.json");
	const link = join(dir, "link.json");
	writeFileSync(real, "{}");
	symlinkSync(real, link);
	assert.deepEqual(saveConfig({ enabled: false, shake: false, character: "jelly" }, link), { ok: true });
	assert.equal(JSON.parse(readFileSync(real, "utf8")).character, "jelly");
	assert.ok(lstatSync(link).isSymbolicLink());
});

test("safeText removes terminal control sequences and control characters", () => {
	const hostile = "/tmp/\u001b]0;pwned\u0007a\u001b[31mred\u001b[0m\nb\r\u0000c\u009b2Jd\u202eevil";
	assert.equal(safeText(hostile), "/tmp/aredbcdevil");
	assert.equal(safeText(new Error("bad \u001b[2Jfile")), "bad file");
	assert.equal(safeText("x\u001b]8;;http://evil\u001b\\link\u001b]8;;\u001b\\"), "xlink");
});

test("safeText leaves a legitimate path untouched: spaces, length and non-ASCII", () => {
	const path = `/home/me/My  Pictures/${"long-name-".repeat(60)}/한글 ☃ .gif `;
	assert.equal(safeText(path), path);
});

test("saveConfig refuses to overwrite an existing config that is broken or not an object", () => {
	const dir = mkdtempSync(join(saveRoot, "invalid-"));
	for (const body of ["{ not json", "", "[]", "null", "42"]) {
		const file = join(dir, "power-mode.json");
		writeFileSync(file, body);
		const result = saveConfig({ enabled: true, shake: true, character: "bun" }, file);
		assert.equal(result.ok, false, body);
		assert.equal(readFileSync(file, "utf8"), body);
	}
	assert.deepEqual(readdirSync(dir), ["power-mode.json"]);
});

test("saveConfig does not replace a dangling link or a non-regular target", () => {
	const dir = mkdtempSync(join(saveRoot, "dangling-"));
	const dangling = join(dir, "dangling.json");
	symlinkSync(join(dir, "missing.json"), dangling);
	assert.equal(saveConfig({ enabled: true, shake: false, character: "kidori" }, dangling).ok, false);
	assert.ok(lstatSync(dangling).isSymbolicLink());
	assert.ok(!existsSync(join(dir, "missing.json")));
	const toDir = join(dir, "to-dir.json");
	mkdirSync(join(dir, "d"));
	symlinkSync(join(dir, "d"), toDir);
	assert.equal(saveConfig({ enabled: true, shake: false, character: "kidori" }, toDir).ok, false);
	assert.ok(lstatSync(toDir).isSymbolicLink());
	assert.deepEqual(readdirSync(dir).sort(), ["d", "dangling.json", "to-dir.json"]);
});

test("saveConfig never deletes a temporary file it did not create", () => {
	const dir = mkdtempSync(join(saveRoot, "foreign-"));
	const file = join(dir, "power-mode.json");
	const foreign = join(dir, "foreign.tmp");
	writeFileSync(foreign, "not mine");
	const result = saveConfig({ enabled: true, shake: false, character: "kidori" }, file, () => foreign);
	assert.equal(result.ok, false);
	assert.equal(readFileSync(foreign, "utf8"), "not mine");
	assert.ok(!existsSync(file));
});

test("Latest makes older tickets stale after a newer ticket or an invalidation", () => {
	const latest = new Latest();
	const first = latest.next();
	assert.ok(latest.isCurrent(first));
	const second = latest.next();
	assert.ok(!latest.isCurrent(first) && latest.isCurrent(second));
	latest.invalidate();
	assert.ok(!latest.isCurrent(second));
});
