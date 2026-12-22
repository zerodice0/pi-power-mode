import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import webpmux from "node-webpmux";
import { CharacterController } from "../character-controller.ts";
import { BUILTIN_NAMES, DOT_GRID, STATE_NAMES, builtinCharacter, customCharacter, dotMapFrame, loadDotMap } from "../character.ts";
import { CharacterImageError, LIMITS, decodeImage, detectFormat, loadImageFile, normalizeDelay } from "../custom-image.ts";
import { encodePng } from "../kitty.ts";
import { characterLayout, placeSprite } from "../layout.ts";
import { COLLAPSE_HOLD_MS, CharacterMachine, DOTMAP_TIMINGS, TYPING_HOLD_MS, frameAt, stillIdlePose } from "../motion.ts";
import { boxResize, fitWithin, paste, scaleNearest } from "../sprite.ts";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "pm-char-"));
const STANDARD_CELL = { widthPx: 9, heightPx: 18 };
const HIDPI_CELL = { widthPx: 18, heightPx: 36 };

// ---- dot maps ----

test("every frame of all four built-in characters fits at both standard and HiDPI sizes", () => {
	assert.deepEqual([...BUILTIN_NAMES], ["kidori", "bun", "boxbot", "jelly"]);
	for (const name of BUILTIN_NAMES) {
		const character = builtinCharacter(name);
		assert.equal(character.name, name);
		assert.equal(character.custom, false);
		for (const cell of [STANDARD_CELL, HIDPI_CELL]) {
			const layout = characterLayout(cell);
			for (const state of STATE_NAMES) {
				for (let frame = 0; frame < DOTMAP_TIMINGS[state].delays.length; frame++) {
					const { sprite, lift } = character.render({ state, frame }, layout.scale);
					const label = `${name} ${state}[${frame}] at ${layout.scale}x`;
					assert.equal(sprite.width, DOT_GRID * layout.scale, label);
					assert.equal(sprite.height, DOT_GRID * layout.scale, label);
					assert.equal(lift, 0, label);
					assert.ok(sprite.rgba.some((v, i) => i % 4 === 3 && v === 255), `${label} has pixels`);
					// Nothing touches the top row: jumps keep their headroom inside the grid.
					assert.ok(sprite.rgba.subarray(0, sprite.width * 4).every((v, i) => i % 4 !== 3 || v === 0), `${label} top row empty`);
					const p = placeSprite(layout, sprite, lift, 10, 1, 80)!;
					assert.ok(p.x >= 0 && p.x + sprite.width <= p.imageWidth, label);
					assert.ok(p.y >= 0 && p.y + sprite.height <= layout.imageHeight, label);
					assert.equal(p.y + sprite.height, layout.skyRows * layout.cellH + layout.footOverlap, label);
				}
			}
		}
	}
});

test("an unknown character name falls back to the default dot map", () => {
	assert.equal(builtinCharacter("nobody").name, "kidori");
});

test("dotMapFrame maps palette keys to pixels and rejects bad input", () => {
	const palette = { a: "#FF8000" };
	const rows = ["a.", ".a"];
	const frame = dotMapFrame(rows, palette, 2);
	assert.deepEqual([...frame.rgba.subarray(0, 4)], [255, 128, 0, 255]);
	assert.equal(frame.rgba[7], 0);
	assert.throws(() => dotMapFrame(["a."], palette, 2), /expected 2 rows/);
	assert.throws(() => dotMapFrame(["a", ".a"], palette, 2), /columns/);
	assert.throws(() => dotMapFrame(["ab", ".a"], palette, 2), /unknown palette key/);
	assert.throws(() => dotMapFrame(rows, { a: "orange" }, 2), /bad palette color/);
});

test("loadDotMap rejects a state with the wrong frame count", () => {
	const frame = Array.from({ length: 2 }, () => "..");
	const map = { name: "x", size: 2, palette: {}, states: { idle: [frame], dance: [frame], jump: [frame], collapse: [frame] } };
	assert.throws(() => loadDotMap(map), /idle needs 2 frames/);
});

// ---- sprites ----

test("scaleNearest repeats pixels and boxResize averages with alpha", () => {
	const two = { width: 2, height: 1, rgba: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) };
	const big = scaleNearest(two, 3);
	assert.equal(big.width, 6);
	assert.deepEqual([...big.rgba.subarray(8, 12)], [255, 0, 0, 255]);
	assert.deepEqual([...big.rgba.subarray(12, 16)], [0, 0, 255, 255]);
	assert.deepEqual(big.rgba.subarray(24, 48), big.rgba.subarray(0, 24));
	const half = { width: 2, height: 1, rgba: new Uint8Array([200, 100, 50, 255, 0, 0, 0, 0]) };
	const one = boxResize(half, 1, 1);
	// A transparent neighbour lowers the alpha but does not darken the colour.
	assert.deepEqual([...one.rgba], [200, 100, 50, 128]);
});

test("fitWithin enlarges by whole numbers and shrinks keeping the aspect ratio", () => {
	const small = { width: 10, height: 5, rgba: new Uint8Array(10 * 5 * 4).fill(255) };
	assert.deepEqual([fitWithin(small, 40, 40).width, fitWithin(small, 40, 40).height], [40, 20]);
	assert.deepEqual([fitWithin(small, 45, 45).width, fitWithin(small, 45, 45).height], [40, 20]);
	const wide = { width: 100, height: 50, rgba: new Uint8Array(100 * 50 * 4).fill(255) };
	assert.deepEqual([fitWithin(wide, 20, 20).width, fitWithin(wide, 20, 20).height], [20, 10]);
});

test("paste clips outside the canvas without shifting the remaining pixels", () => {
	const dot = { width: 2, height: 2, rgba: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) };
	assert.deepEqual([...paste(2, 1, dot, -1, -1)], [13, 14, 15, 16, 0, 0, 0, 0]);
	assert.deepEqual([...paste(2, 1, dot, 1, 0)], [0, 0, 0, 0, 1, 2, 3, 4]);
	assert.deepEqual([...paste(1, 1, dot, -2, 0)], [0, 0, 0, 0]);
});

// ---- custom images ----

test("normalizeDelay: 10 ms and below become 100 ms, nothing is faster than 40 ms", () => {
	assert.equal(normalizeDelay(0), 100);
	assert.equal(normalizeDelay(10), 100);
	assert.equal(normalizeDelay(undefined), 100);
	assert.equal(normalizeDelay(11), 40);
	assert.equal(normalizeDelay(30), 40);
	assert.equal(normalizeDelay(40), 40);
	assert.equal(normalizeDelay(250), 250);
});

test("an animated GIF decodes to frames and delays", async () => {
	const image = await loadImageFile(fixture("anim.gif"));
	assert.ok(image.frames.length > 1);
	assert.equal(image.delays.length, image.frames.length);
	assert.ok(image.delays.every((d) => d >= 40));
	assert.ok(image.frames.every((f) => f.width === 128 && f.height === 128));
	assert.ok(image.frames.some((f) => f.rgba.some((v, i) => i % 4 === 3 && v > 0)));
});

test("an APNG and an animated WebP decode like the GIF", async () => {
	const gif = await loadImageFile(fixture("anim.gif"));
	for (const name of ["anim.apng", "anim.webp"]) {
		const image = await loadImageFile(fixture(name));
		assert.equal(image.frames.length, gif.frames.length, name);
		assert.equal(image.delays.length, image.frames.length, name);
		assert.ok(image.delays.every((d) => d >= 40), name);
		assert.ok(image.frames.every((f) => f.width === 128 && f.height === 128), name);
		assert.ok(image.frames.some((f) => f.rgba.some((v, i) => i % 4 === 3 && v > 0)), name);
	}
});

test("a still PNG decodes to one frame, and a large image is kept at most 160 px", async () => {
	const png = encodePng(2, 2, new Uint8Array(16).fill(255));
	const still = await decodeImage(png);
	assert.equal(still.frames.length, 1);
	assert.deepEqual([still.frames[0]!.width, still.frames[0]!.height], [2, 2]);
	assert.deepEqual(still.delays, [100]);
	const big = await decodeImage(encodePng(400, 200, new Uint8Array(400 * 200 * 4).fill(255)));
	assert.deepEqual([big.frames[0]!.width, big.frames[0]!.height], [160, 80]);
});

test("detectFormat reads the magic bytes, not the extension", () => {
	assert.equal(detectFormat(Buffer.from("GIF89a....")), "gif");
	assert.equal(detectFormat(encodePng(1, 1, new Uint8Array(4))), "png");
	assert.equal(detectFormat(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "webp");
	assert.equal(detectFormat(Buffer.from("hello world, not an image")), undefined);
});

// A PNG whose headers claim a size; only the chunk headers are read before the limits are applied.
function fakePng(width: number, height: number, frames?: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		out.write(type, 4, "ascii");
		data.copy(out, 8);
		return out;
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
	if (frames !== undefined) {
		const actl = Buffer.alloc(8);
		actl.writeUInt32BE(frames, 0);
		parts.push(chunk("acTL", actl));
	}
	parts.push(chunk("IDAT", Buffer.alloc(0)), chunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(parts);
}

// A GIF with `count` 1x1 frames; the frame count is checked before any pixel is decoded.
function fakeGif(count: number): Buffer {
	const header = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]);
	const frame = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]);
	return Buffer.concat([header, ...Array.from({ length: count }, () => frame), Buffer.from([0x3b])]);
}

test("limits: too many frames, too many pixels per frame and too many in total are refused", async () => {
	await assert.rejects(decodeImage(fakePng(8, 8, LIMITS.frames + 1)), /too many frames/);
	await assert.rejects(decodeImage(fakePng(3000, 3000)), /too large/);
	await assert.rejects(decodeImage(fakePng(1500, 1500, 30)), /animation is too large/);
	await assert.rejects(decodeImage(fakeGif(LIMITS.frames + 1)), /too many frames/);
});

test("limits: the frame limit itself is allowed by the header check", async () => {
	// 120 frames with a valid header gets past the limits and fails later only because the data is not a real APNG.
	await assert.rejects(decodeImage(fakePng(8, 8, LIMITS.frames)), (error: unknown) => error instanceof CharacterImageError && !/too many/.test(error.message));
});

test("a file over 20 MB, a missing file, a directory and junk are refused with a readable error", async () => {
	const dir = tmp();
	const big = join(dir, "big.gif");
	writeFileSync(big, Buffer.alloc(LIMITS.fileBytes + 1));
	await assert.rejects(loadImageFile(big), /file is too large/);
	await assert.rejects(loadImageFile(join(dir, "none.gif")), /cannot read the file/);
	await assert.rejects(loadImageFile(dir), /not a file/);
	const junk = join(dir, "junk.gif");
	writeFileSync(junk, "this is not an image");
	await assert.rejects(loadImageFile(junk), /not a GIF, PNG or WebP/);
	const truncated = join(dir, "cut.gif");
	writeFileSync(truncated, Buffer.from("GIF89a\x10\x00\x10\x00"));
	await assert.rejects(loadImageFile(truncated), CharacterImageError);
});

test("a custom character plays the animation when dancing and shows the first frame otherwise", async () => {
	const image = await loadImageFile(fixture("anim.gif"));
	const character = customCharacter("anim", image);
	assert.equal(character.custom, true);
	assert.deepEqual(character.timings.dance.delays, image.delays);
	const { scale } = characterLayout(STANDARD_CELL);
	const first = character.render({ state: "idle", frame: 0 }, scale);
	assert.ok(first.sprite.width <= 20);
	assert.equal(first.lift, 0);
	const a = character.render({ state: "dance", frame: 0 }, scale).sprite;
	const b = character.render({ state: "dance", frame: 1 }, scale).sprite;
	assert.notDeepEqual([...a.rgba], [...b.rgba]);
});

test("custom character: jump lifts and returns, collapse flattens and holds, a still image bobs when dancing", () => {
	const still = { frames: [{ width: 4, height: 4, rgba: new Uint8Array(64).fill(255) }], delays: [100] };
	const character = customCharacter("still", still);
	const room = (DOT_GRID - 20) * 2;
	const lifts = [0, 1, 2, 3].map((frame) => character.render({ state: "jump", frame }, 2).lift);
	assert.deepEqual(lifts, [0.5, 1, 0.75, 0.3].map((f) => f * room));
	const standing = character.render({ state: "idle", frame: 0 }, 2).sprite;
	const flat = character.render({ state: "collapse", frame: 2 }, 2).sprite;
	assert.equal(flat.height, Math.round(standing.height * 0.5));
	assert.equal(flat.width, standing.width);
	assert.deepEqual(character.timings.dance.delays, [250, 250]);
	assert.equal(character.render({ state: "dance", frame: 0 }, 2).lift, 0);
	assert.ok(character.render({ state: "dance", frame: 1 }, 2).lift > 0);
	assert.equal(character.timings.idle.delays[0], Number.POSITIVE_INFINITY);
});

test("a full-height custom character fits every pose without clamping its lift", () => {
	const still = { frames: [{ width: 4, height: 4, rgba: new Uint8Array(64).fill(255) }], delays: [100] };
	const character = customCharacter("still", still);
	for (const cell of [STANDARD_CELL, HIDPI_CELL]) {
		const layout = characterLayout(cell);
		const ground = layout.skyRows * layout.cellH + layout.footOverlap;
		const peak = character.render({ state: "jump", frame: 1 }, layout.scale);
		assert.equal(peak.sprite.height, 20 * layout.scale);
		assert.equal(peak.lift, 4 * layout.scale);
		for (const state of STATE_NAMES) {
			for (let frame = 0; frame < character.timings[state].delays.length; frame++) {
				const { sprite, lift } = character.render({ state, frame }, layout.scale);
				const p = placeSprite(layout, sprite, lift, 10, 1, 80)!;
				const label = `${state}[${frame}] at ${layout.scale}x`;
				assert.equal(p.y, Math.round(ground - sprite.height - lift), label);
				assert.ok(p.y >= 0 && p.y + sprite.height <= layout.imageHeight, label);
				assert.ok(p.x >= 0 && p.x + sprite.width <= p.imageWidth, label);
			}
		}
	}
});

// ---- state transitions ----

test("frameAt: loops, one-shots and held last frames", () => {
	const loop = { delays: [500, 500], loop: true };
	assert.deepEqual(frameAt(loop, 0), { frame: 0, remaining: 500 });
	assert.deepEqual(frameAt(loop, 499), { frame: 0, remaining: 1 });
	assert.deepEqual(frameAt(loop, 500), { frame: 1, remaining: 500 });
	assert.deepEqual(frameAt(loop, 1000), { frame: 0, remaining: 500 });
	const jump = DOTMAP_TIMINGS.jump;
	assert.equal(frameAt(jump, 110).frame, 1);
	assert.equal(frameAt(jump, 200).frame, 2);
	assert.equal(frameAt(jump, 310).frame, 3);
	assert.equal(frameAt(jump, 430).remaining, undefined);
	const collapse = DOTMAP_TIMINGS.collapse;
	assert.equal(frameAt(collapse, 159).frame, 0);
	assert.equal(frameAt(collapse, 160).frame, 1);
	assert.deepEqual(frameAt(collapse, 380), { frame: 2, remaining: undefined });
	assert.deepEqual(frameAt(collapse, 9999), { frame: 2, remaining: undefined });
});

test("idle breathes: frame 0 for 500 ms, frame 1 for 500 ms, then again", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 1000);
	assert.deepEqual(m.at(1000), { state: "idle", frame: 0, nextChangeAt: 1500 });
	assert.deepEqual(m.at(1500), { state: "idle", frame: 1, nextChangeAt: 2000 });
	assert.equal(m.at(2000).frame, 0);
});

test("typing dances at 250 ms a frame and returns to idle 600 ms after the last key", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.typed(100);
	assert.deepEqual(m.at(100), { state: "dance", frame: 0, nextChangeAt: 350 });
	assert.equal(m.at(350).frame, 1);
	m.typed(500); // phase continues, the hold is extended
	assert.equal(m.at(600).frame, 2);
	assert.equal(m.at(500 + TYPING_HOLD_MS - 1).state, "dance");
	const end = m.at(500 + TYPING_HOLD_MS);
	assert.equal(end.state, "idle");
	// Last key at 500: the hold ends at 1100 whatever the dance frame boundary.
	assert.equal(m.at(850).nextChangeAt, 1100);
});

test("the agent working dances from agent_start to agent_settled", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.setWorking(true, 10_000);
	assert.equal(m.at(10_000).state, "dance");
	assert.equal(m.at(20_000).state, "dance");
	assert.equal(m.at(20_000).nextChangeAt! > 20_000, true);
	m.setWorking(false, 20_000);
	assert.equal(m.at(20_001).state, "idle");
});

test("working keeps dancing while typing stops; typing stops dancing only when both are over", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.setWorking(true, 0);
	m.typed(100);
	assert.equal(m.at(100 + TYPING_HOLD_MS + 1).state, "dance");
	m.setWorking(false, 2000);
	assert.equal(m.at(2001).state, "idle");
});

test("a finished response jumps once with 110/90/110/120 ms frames, then idles", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.jump(1000);
	assert.deepEqual(m.at(1000), { state: "jump", frame: 0, nextChangeAt: 1110 });
	assert.deepEqual(m.at(1110), { state: "jump", frame: 1, nextChangeAt: 1200 });
	assert.equal(m.at(1200).frame, 2);
	assert.equal(m.at(1310).frame, 3);
	assert.equal(m.at(1430).state, "idle");
});

test("an error collapses (160 then 220 ms, then the last frame) and holds about two seconds", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.setWorking(true, 0);
	m.collapse(5000);
	assert.deepEqual(m.at(5000), { state: "collapse", frame: 0, nextChangeAt: 5160 });
	assert.deepEqual(m.at(5160), { state: "collapse", frame: 1, nextChangeAt: 5380 });
	// Held: the next change is the end of the hold, not another frame.
	assert.deepEqual(m.at(5380), { state: "collapse", frame: 2, nextChangeAt: 5000 + COLLAPSE_HOLD_MS });
	assert.equal(m.at(5000 + COLLAPSE_HOLD_MS - 1).state, "collapse");
	assert.equal(m.at(5000 + COLLAPSE_HOLD_MS).state, "dance");
});

test("a jump is ignored while collapsed, and a collapse cancels a running jump", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.collapse(1000);
	m.jump(1500);
	assert.equal(m.at(1500).state, "collapse");
	assert.equal(m.at(3000).state, "idle");
	m.jump(4000);
	m.collapse(4050);
	assert.equal(m.at(4060).state, "collapse");
});

test("switching character resets one-shot animations", () => {
	const m = new CharacterMachine(DOTMAP_TIMINGS, 0);
	m.collapse(1000);
	m.setTimings(DOTMAP_TIMINGS, 1100);
	assert.equal(m.at(1100).state, "idle");
});

// ---- layout ----

test("standard and HiDPI cells need one blank line, and the image includes the border row", () => {
	const l = characterLayout(STANDARD_CELL);
	assert.deepEqual([l.scale, l.skyRows, l.imageRows, l.imageHeight, l.footOverlap], [1, 1, 2, 36, 9]);
	const hidpi = characterLayout(HIDPI_CELL);
	assert.deepEqual([hidpi.scale, hidpi.skyRows, hidpi.imageRows, hidpi.imageHeight, hidpi.footOverlap], [2, 1, 2, 72, 18]);
	assert.equal(characterLayout({ widthPx: 12, heightPx: 24 }).skyRows, 1);
	// Small cells still need more room at the minimum scale.
	assert.equal(characterLayout({ widthPx: 7, heightPx: 14 }).skyRows, 2);
	assert.equal(characterLayout({ widthPx: 5, heightPx: 10 }).skyRows, 2);
	assert.ok(characterLayout({ widthPx: 0, heightPx: 0 }).skyRows >= 1);
});

const sprite24 = { width: 24, height: 24, rgba: new Uint8Array(24 * 24 * 4) };

test("the character is centred over the cursor cell", () => {
	const layout = characterLayout(STANDARD_CELL);
	const p = placeSprite(layout, sprite24, 0, 20, 1, 80)!;
	// Sprite centre = image left + x + 12 px = centre of column 20.
	assert.equal(p.col * 9 + p.x + 12, Math.round(20.5 * 9));
	assert.equal(p.imageWidth, p.cols * 9);
	assert.ok(p.x >= 0 && p.x + 24 <= p.imageWidth);
	// Feet sit on the middle of the border row: one blank row plus half a cell.
	assert.equal(p.y + 24, 18 + 9);
	// A two-column character moves the centre by half a cell.
	const wide = placeSprite(layout, sprite24, 0, 20, 2, 80)!;
	assert.ok([4, 5].includes(wide.col * 9 + wide.x - (p.col * 9 + p.x)));
});

test("the character stays inside the screen at both edges", () => {
	const layout = characterLayout(STANDARD_CELL);
	const left = placeSprite(layout, sprite24, 0, 0, 1, 80)!;
	assert.deepEqual([left.col, left.x], [0, 0]);
	const right = placeSprite(layout, sprite24, 0, 79, 1, 80)!;
	assert.equal(right.col * 9 + right.x + 24, 80 * 9);
	assert.ok(right.col + right.cols <= 80);
	// Nowhere to put it on a screen narrower than the sprite.
	assert.equal(placeSprite(layout, sprite24, 0, 1, 1, 2), undefined);
});

test("a lift raises the sprite but never above the image", () => {
	const layout = characterLayout(STANDARD_CELL);
	const ground = placeSprite(layout, sprite24, 0, 10, 1, 80)!.y;
	assert.equal(placeSprite(layout, sprite24, 2, 10, 1, 80)!.y, ground - 2);
	assert.equal(placeSprite(layout, sprite24, 500, 10, 1, 80)!.y, 0);
});

// ---- animated WebP with partial frames ----

type PartialFrame = {
	width: number;
	height: number;
	color: [number, number, number];
	x: number;
	y: number;
	alpha?: number;
	blend?: boolean;
	dispose?: boolean;
};

/** An animated WebP assembled by hand. `x` and `y` are real pixel offsets (the file stores them halved). */
async function buildWebp(canvas: number, frames: PartialFrame[]): Promise<Buffer> {
	const { Image } = webpmux;
	await Image.initLib();
	const parts = [];
	for (const f of frames) {
		const rgba = Buffer.alloc(f.width * f.height * 4);
		for (let i = 0; i < f.width * f.height; i++) rgba.set([...f.color, f.alpha ?? 255], i * 4);
		const img = await Image.getEmptyImage();
		await img.setImageData(rgba, { width: f.width, height: f.height, lossless: 9, exact: true });
		parts.push({ img, x: f.x / 2, y: f.y / 2, delay: 100, blend: f.blend ?? false, dispose: f.dispose ?? false });
	}
	return Image.save(null, { width: canvas, height: canvas, frames: parts });
}

const pixel = (frame: { width: number; rgba: Uint8Array }, x: number, y: number) => [...frame.rgba.subarray((y * frame.width + x) * 4, (y * frame.width + x) * 4 + 4)];

test("an animated WebP with partial frames is composed at twice the offsets node-webpmux reports", async () => {
	const red: [number, number, number] = [255, 0, 0];
	const blue: [number, number, number] = [0, 0, 255];
	const buf = await buildWebp(32, [
		{ width: 32, height: 32, color: red, x: 0, y: 0 },
		{ width: 8, height: 6, color: blue, x: 10, y: 6 },
		{ width: 8, height: 6, color: blue, x: 16, y: 24, dispose: true },
		{ width: 8, height: 6, color: blue, x: 0, y: 0 },
	]);
	const image = await decodeImage(buf);
	assert.equal(image.frames.length, 4);
	const [f0, f1, f2, f3] = image.frames as [typeof image.frames[0], typeof image.frames[0], typeof image.frames[0], typeof image.frames[0]];
	assert.deepEqual(pixel(f0, 10, 6), [255, 0, 0, 255]);
	// Frame 2 covers x 10..17 and y 6..11 exactly: one pixel outside stays red.
	assert.deepEqual(pixel(f1, 10, 6), [0, 0, 255, 255]);
	assert.deepEqual(pixel(f1, 17, 11), [0, 0, 255, 255]);
	assert.deepEqual(pixel(f1, 9, 6), [255, 0, 0, 255]);
	assert.deepEqual(pixel(f1, 18, 6), [255, 0, 0, 255]);
	assert.deepEqual(pixel(f1, 10, 12), [255, 0, 0, 255]);
	assert.deepEqual(pixel(f1, 5, 3), [255, 0, 0, 255]);
	// Frame 3 sits at (16, 24) and is disposed to transparent afterwards.
	assert.deepEqual(pixel(f2, 16, 24), [0, 0, 255, 255]);
	assert.deepEqual(pixel(f2, 23, 29), [0, 0, 255, 255]);
	assert.deepEqual(pixel(f2, 15, 24), [255, 0, 0, 255]);
	assert.equal(pixel(f3, 16, 24)[3], 0);
	assert.deepEqual(pixel(f3, 0, 0), [0, 0, 255, 255]);
	assert.deepEqual(pixel(f3, 10, 6), [0, 0, 255, 255]);
});

test("blending animated WebP rounds color and alpha instead of truncating", async () => {
	const buf = await buildWebp(4, [
		{ width: 4, height: 4, color: [3, 3, 3], x: 0, y: 0 },
		{ width: 2, height: 2, color: [3, 3, 3], alpha: 127, x: 2, y: 2 },
		{ width: 4, height: 4, color: [3, 3, 3], alpha: 5, x: 0, y: 0, blend: true },
	]);
	const { frames } = await decodeImage(buf);
	// The same color stays at 3 over an opaque pixel; over 127 alpha, the new alpha is about 129.51.
	assert.deepEqual(pixel(frames[2]!, 0, 0), [3, 3, 3, 255]);
	assert.deepEqual(pixel(frames[2]!, 2, 2), [3, 3, 3, 130]);
});

test("an animated WebP whose frame lies outside the canvas is refused", async () => {
	const buf = await buildWebp(32, [
		{ width: 32, height: 32, color: [255, 0, 0], x: 0, y: 0 },
		{ width: 8, height: 6, color: [0, 0, 255], x: 40, y: 0 },
	]);
	await assert.rejects(decodeImage(buf), /frame 2 lies outside the 32x32 canvas/);
});

function pngChunk(type: string, data: Buffer): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	return out;
}

test("APNG PREVIOUS restores the canvas after the preceding frame's BACKGROUND disposal", async () => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(2, 0);
	ihdr.writeUInt32BE(1, 4);
	ihdr.set([8, 6], 8);
	const actl = Buffer.alloc(8);
	actl.writeUInt32BE(3, 0);
	const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("acTL", actl)];
	let seq = 0;
	const add = (width: number, dispose: number, pixels: number[]) => {
		const control = Buffer.alloc(26);
		control.writeUInt32BE(seq++, 0);
		control.writeUInt32BE(width, 4);
		control.writeUInt32BE(1, 8);
		control[24] = dispose;
		parts.push(pngChunk("fcTL", control));
		const data = deflateSync(Buffer.from([0, ...pixels]));
		if (seq === 1) parts.push(pngChunk("IDAT", data));
		else {
			const prefix = Buffer.alloc(4);
			prefix.writeUInt32BE(seq++, 0);
			parts.push(pngChunk("fdAT", Buffer.concat([prefix, data])));
		}
	};
	add(2, 1, [255, 0, 0, 255, 255, 0, 0, 255]);
	add(1, 2, [0, 255, 0, 255]);
	add(1, 0, [0, 0, 255, 255]);
	parts.push(pngChunk("IEND", Buffer.alloc(0)));
	const { frames } = await decodeImage(Buffer.concat(parts));
	assert.deepEqual(pixel(frames[2]!, 0, 0), [0, 0, 255, 255]);
	assert.deepEqual(pixel(frames[2]!, 1, 0), [0, 0, 0, 0]);
});

test("an APNG with more frame control chunks than its header declares is refused", async () => {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(8, 0);
	ihdr.writeUInt32BE(8, 4);
	const actl = Buffer.alloc(8);
	actl.writeUInt32BE(1, 0);
	const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), pngChunk("acTL", actl)];
	for (let i = 0; i < LIMITS.frames + 1; i++) parts.push(pngChunk("fcTL", Buffer.alloc(26)));
	parts.push(pngChunk("IDAT", Buffer.alloc(0)), pngChunk("IEND", Buffer.alloc(0)));
	await assert.rejects(decodeImage(Buffer.concat(parts)), /too many frames/);
});

test("the total pixel limit is 16 million", () => {
	assert.equal(LIMITS.totalPixels, 16_000_000);
});

// ---- still idle (fullscreen) and the controller's visibility ----

test("stillIdlePose freezes only the idle pose", () => {
	assert.deepEqual(stillIdlePose({ state: "idle", frame: 1, nextChangeAt: 500 }), { state: "idle", frame: 0, nextChangeAt: undefined });
	const dance = { state: "dance" as const, frame: 2, nextChangeAt: 700 };
	assert.deepEqual(stillIdlePose(dance), dance);
});

test("the controller asks for renders only for a character that was shown, and a still idle never does", () => {
	let now = 1000;
	const character = builtinCharacter("kidori");
	const controller = new CharacterController(character, () => now);
	let renders = 0;
	const request = () => renders++;
	controller.typed();
	assert.equal(renders, 0, "nothing was shown yet, so typing asks for no render");
	const dance = controller.peek(true);
	assert.equal(dance.state, "dance");
	controller.shown(dance, request);
	controller.typed();
	assert.equal(renders, 1);
	controller.hidden();
	controller.typed();
	assert.equal(renders, 1, "a hidden character does not ask for renders");
	now += TYPING_HOLD_MS + 100;
	const idle = controller.peek(true);
	assert.deepEqual([idle.state, idle.frame, idle.nextChangeAt], ["idle", 0, undefined]);
	assert.equal(controller.peek(false).state, "idle");
	controller.stop();
});
