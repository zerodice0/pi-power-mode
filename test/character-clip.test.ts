import assert from "node:assert/strict";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { CharacterClips } from "../character-clip.ts";
import { CharacterController } from "../character-controller.ts";
import { BUILTIN_NAMES, STATE_NAMES, builtinCharacter, customCharacter } from "../character.ts";
import { characterLayout, ompDrawingCell, placeSprite } from "../layout.ts";
import { COLLAPSE_HOLD_MS, type StateName, TYPING_HOLD_MS } from "../motion.ts";
import { paste, type Sprite } from "../sprite.ts";

function decodePng(png: Buffer): Sprite {
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	assert.equal(png.toString("ascii", 37, 41), "IDAT");
	const stride = width * 4;
	const raw = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
	assert.equal(raw.length, (stride + 1) * height);
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0, at = 0; y < height; y++, at += stride + 1) {
		assert.equal(raw[at], 0);
		rgba.set(raw.subarray(at + 1, at + stride + 1), y * stride);
	}
	return { width, height, rgba };
}

function patternedSprite(width: number, height: number, color: number): Sprite {
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if ((x + y) % 3 !== 0) rgba.set([color, x % 256, y % 256, 200], (y * width + x) * 4);
		}
	}
	return { width, height, rgba };
}

const custom = customCharacter("varied size", {
	frames: [patternedSprite(5, 16, 80), patternedSprite(19, 8, 140), patternedSprite(9, 10, 200)],
	delays: [140, 240, 340],
});

for (const character of [...BUILTIN_NAMES.map(builtinCharacter), custom]) {
	test(`${character.name}: character clips match per-pose placement and atlas slices`, () => {
		for (const cell of [{ widthPx: 9, heightPx: 18 }, { widthPx: 11, heightPx: 36 }]) {
			const layout = characterLayout(cell);
			const clips = new CharacterClips(character, layout);
			const { imageHeight, imageRows, cellW } = layout;
			const sources = STATE_NAMES.flatMap(state => character.timings[state].delays.map((_, frame) => ({
				state, frame, ...character.render({ state, frame }, layout.scale),
			})));
			const minimumCols = Math.max(...sources.map(({ sprite }) => Math.ceil(sprite.width / cellW)));
			assert.equal(clips.fit(0, 1, minimumCols - 1), undefined);
			for (const screenCols of [23, minimumCols]) {
				for (const caretWidth of [1, 2]) {
					for (const caretCol of new Set([0, 1, 2, Math.floor(screenCols / 2), screenCols - 2, screenCols - 1].filter(col => col < screenCols))) {
						const fit = clips.fit(caretCol, caretWidth, screenCols)!;
						const placements = sources.map(({ sprite, lift }) => placeSprite(layout, sprite, lift, caretCol, caretWidth, screenCols)!);
						const first = Math.min(...placements.map(placed => placed.col));
						const pastLast = Math.max(...placements.map(placed => placed.col + placed.cols));
						assert.equal(caretCol + fit.dx, first);
						assert.equal(fit.cols, pastLast - first);
						assert.equal(fit.width, fit.cols * cellW);
						assert.equal(fit.rows, imageRows);
						assert.equal(fit.height, imageHeight);
						for (const state of STATE_NAMES) {
							const count = state === "idle" ? 1 : character.timings[state].delays.length;
							const pngs = clips.pngs(fit, state);
							assert.equal(pngs.length, count);
							const atlas = decodePng(clips.atlas(fit, state));
							assert.equal(atlas.width, fit.width);
							assert.equal(atlas.height, fit.height * count);
							const pixelsPerFrame = fit.width * fit.height * 4;
							for (let frame = 0; frame < count; frame++) {
								const picture = decodePng(pngs[frame]!);
								assert.equal(picture.width, fit.width);
								assert.equal(picture.height, fit.height);
								assert.deepEqual(atlas.rgba.subarray(frame * pixelsPerFrame, (frame + 1) * pixelsPerFrame), picture.rgba);
								const index = sources.findIndex(source => source.state === state && source.frame === frame);
								const { sprite } = sources[index]!;
								const { col, x, y } = placements[index]!;
								assert.deepEqual(
									paste(screenCols * cellW, imageHeight, picture, (caretCol + fit.dx) * cellW, 0),
									paste(screenCols * cellW, imageHeight, sprite, col * cellW + x, y),
									`${state} frame ${frame} at ${caretCol}/${screenCols} (${caretWidth} wide)`,
								);
							}
						}
					}
				}
			}
		}
	});
}

test("fit identity only changes when caret width or an uncapped edge distance changes", () => {
	const clips = new CharacterClips(builtinCharacter("kidori"), characterLayout({ widthPx: 9, heightPx: 18 }));
	for (const width of [1, 2]) {
		const middle = clips.fit(12, width, 80)!;
		assert.strictEqual(clips.fit(55, width, 80), middle);
		assert.strictEqual(clips.fit(20, width, 40), middle);
		const left = clips.fit(0, width, 80)!;
		const right = clips.fit(80 - width, width, 80)!;
		assert.notEqual(middle, left);
		assert.notEqual(middle, right);
		assert.strictEqual(clips.fit(0, width, 40), left);
		assert.strictEqual(clips.fit(40 - width, width, 40), right);
	}
	assert.notEqual(clips.fit(12, 1, 80), clips.fit(12, 2, 80));
});

test("a maximum-length custom clip retains its last frame in the atlas", () => {
	const source = patternedSprite(140, 140, 80);
	const last = patternedSprite(140, 140, 200);
	const character = customCharacter("long", {
		frames: [...Array<Sprite>(119).fill(source), last], delays: Array<number>(120).fill(50),
	});
	const clips = new CharacterClips(character, characterLayout(ompDrawingCell({ w: 256, h: 128 })));
	const fit = clips.fit(12, 1, 24)!;
	const atlas = decodePng(clips.atlas(fit, "dance"));
	const pngs = clips.pngs(fit, "dance");
	assert.equal(atlas.height, fit.height * 120);
	assert.equal(pngs.length, 120);
	assert.deepEqual(atlas.rgba.subarray(-fit.width * fit.height * 4), decodePng(pngs[119]!).rgba);
	assert.notDeepEqual(decodePng(pngs[119]!).rgba, decodePng(pngs[0]!).rgba);
});

test("peekState reports state deadlines, not frame deadlines", () => {
	let now = 100;
	const character = builtinCharacter("kidori");
	const controller = new CharacterController(character, () => now);
	const expect = (state: StateName, endsAt: number | undefined) => assert.deepEqual(controller.peekState(), { state, endsAt });
	expect("idle", undefined);
	controller.typed();
	const typingEnd = now + TYPING_HOLD_MS;
	expect("dance", typingEnd);
	now = typingEnd - 1;
	expect("dance", typingEnd);
	now++;
	expect("idle", undefined);

	controller.setWorking(true);
	controller.typed();
	expect("dance", undefined);
	now += 50;
	controller.setWorking(false);
	expect("dance", typingEnd + TYPING_HOLD_MS);
	controller.jump();
	const jumpEnd = now + character.timings.jump.delays.reduce((sum, delay) => sum + delay, 0);
	expect("jump", jumpEnd);
	now = jumpEnd - 1;
	expect("jump", jumpEnd);
	now++;
	expect("dance", typingEnd + TYPING_HOLD_MS);

	controller.collapse();
	const collapseEnd = now + COLLAPSE_HOLD_MS;
	expect("collapse", collapseEnd);
	controller.jump();
	now = collapseEnd - 1;
	controller.typed();
	expect("collapse", collapseEnd);
	now = collapseEnd;
	expect("dance", collapseEnd - 1 + TYPING_HOLD_MS);
	now += TYPING_HOLD_MS;
	expect("idle", undefined);

	controller.collapse();
	expect("collapse", now + COLLAPSE_HOLD_MS);
	now += COLLAPSE_HOLD_MS;
	expect("idle", undefined);
});
