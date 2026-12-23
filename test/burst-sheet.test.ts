import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { burstAtlas, burstSheet } from "../burst-sheet.ts";
import { drawDotImage } from "../dots.ts";
import { advance, burst, type Particle } from "../particles.ts";

function seeded(seed: number): () => number {
	return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function clippingBurst(): () => number {
	let i = -1;
	return () => {
		const call = i++;
		return call % 6 === 2 && call >= 3 * 6 ? 0.01 : 0.99;
	};
}

function withRandom<T>(makeRandom: () => () => number, fn: () => T): T {
	const original = Math.random;
	Math.random = makeRandom();
	try {
		return fn();
	} finally {
		Math.random = original;
	}
}

function scanlines(png: Buffer, width: number, height: number): Buffer {
	assert.equal(png.readUInt32BE(16), width);
	assert.equal(png.readUInt32BE(20), height);
	assert.deepEqual([...png.subarray(24, 29)], [8, 6, 0, 0, 0]);
	const chunks: Buffer[] = [];
	for (let pos = 8; pos < png.length; ) {
		const size = png.readUInt32BE(pos);
		if (png.toString("ascii", pos + 4, pos + 8) === "IDAT") chunks.push(png.subarray(pos + 8, pos + 8 + size));
		pos += size + 12;
	}
	const stride = width * 4 + 1;
	const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: height * stride });
	assert.equal(raw.length, height * stride);
	for (let pos = 0; pos < raw.length; pos += stride) assert.equal(raw[pos], 0, "Unfiltered scanline");
	return raw;
}

function checkBurst(cw: number, ch: number, ms: number, caretWidth: number, makeRandom: () => () => number) {
	const { pngs, ...layout } = withRandom(makeRandom, () => burstSheet(cw, ch, ms, caretWidth));
	const { png, width: atlasW, height: atlasH, variants: [atlasFrames] } = burstAtlas(cw, ch, ms, caretWidth, [layout.particles], 0);
	const { width, height, cols, rows, frames, left, up } = layout;
	assert.equal(pngs.length, frames);
	assert.equal(width, cols * cw);
	assert.equal(height, rows * ch);
	assert.ok(left >= 0 && left < cols);
	assert.ok(up >= 0 && up < rows);
	const stride = width * 4 + 1;
	const atlas = scanlines(png!, atlasW, atlasH);
	const atlasStride = atlasW * 4 + 1;

	const cursor = { col: 32, row: 16, width: caretWidth };
	const particles: Particle[] = [];
	withRandom(makeRandom, () => burst(particles, cursor.col, cursor.row));
	const originX = (cursor.col - left) * cw;
	const originY = (cursor.row - up) * ch;
	let minCol = cursor.col, maxCol = cursor.col, minRow = cursor.row, maxRow = cursor.row;
	let frame = 0;
	while (particles.length) {
		// Render in a larger viewport first so a dot that straddles an edge is cropped, not discarded.
		const reference = drawDotImage(particles, cw, ch, 64, 32, cursor)!;
		const ref = scanlines(reference.png, reference.width, reference.height);
		const refStride = reference.width * 4 + 1;
		const picture = scanlines(pngs[frame]!, width, height);
		const expected = Buffer.alloc(picture.length);
		for (let y = 0; y < reference.height; y++) {
			for (let x = 0; x < reference.width; x++) {
				const src = y * refStride + 1 + x * 4;
				if (ref[src + 3] === 0) continue;
				const screenX = reference.col * cw + x;
				const col = Math.floor(screenX / cw);
				const row = Math.floor(y / ch);
				assert.ok(row !== cursor.row || col < cursor.col || col >= cursor.col + cursor.width, "Caret cells stay empty");
				minCol = Math.min(minCol, col);
				maxCol = Math.max(maxCol, col);
				minRow = Math.min(minRow, row);
				maxRow = Math.max(maxRow, row);
				const dx = screenX - originX;
				const dy = y - originY;
				assert.ok(dx >= 0 && dx < width && dy >= 0 && dy < height, "Painted pixels fit the canvas");
				ref.copy(expected, dy * stride + 1 + dx * 4, src, src + 4);
			}
		}
		assert.deepEqual(picture, expected, `Picture ${frame}`);
		const fromAtlas = Buffer.alloc(picture.length);
		const part = atlasFrames![frame];
		if (part) {
			for (let y = 0; y < part.rows * ch; y++) {
				const source = (part.y + y) * atlasStride + 1 + part.x * 4;
				const target = ((part.row + up) * ch + y) * stride + 1 + (part.col + left) * cw * 4;
				atlas.copy(fromAtlas, target, source, source + part.cols * cw * 4);
			}
		}
		assert.deepEqual(fromAtlas, picture, `Atlas slice ${frame}`);
		advance(particles, ms);
		frame++;
	}
	assert.equal(frame + 1, frames);
	const blank = Buffer.alloc(height * stride);
	assert.deepEqual(scanlines(pngs[frame]!, width, height), blank);
	assert.equal(atlasFrames![frame], undefined);
	assert.deepEqual([cols, rows, left, up], [maxCol - minCol + 1, maxRow - minRow + 1, cursor.col - minCol, cursor.row - minRow]);
	return layout;
}

for (const ms of [33, 50]) {
	test(`burst sheet and atlas match live dot rendering at ${ms} ms`, () => {
		checkBurst(9, 18, ms, 1, () => seeded(27));
		checkBurst(6, 18, ms, 2, () => seeded(123));
		checkBurst(1, 1, ms, 2, () => seeded(7));
	});
}

test("a tall composer retains pixels more than four rows below the caret", () => {
	const { rows, up } = checkBurst(9, 18, 33, 1, clippingBurst);
	assert(rows - up - 1 > 4);
});

test("burst sheets and packed atlases enforce the PNG pixel limit", () => {
	assert.throws(() => burstSheet(2048, 2049, 33, 1), /pixel limit/);
	assert.throws(() => burstAtlas(2048, 2049, 33, 1, [], 0), /pixel limit/);
});

test("a spawn can be completely masked on a small cell without losing the moving pictures", () => {
	const seed: Particle[] = [];
	withRandom(() => () => 0, () => burst(seed, 0, 0));
	const start = burstAtlas(8, 11, 50, 1, [seed], 0, 1);
	assert.equal(start.png, undefined);
	assert.deepEqual(start.variants, [[undefined]]);
	assert(burstAtlas(8, 11, 50, 1, [seed], 1).png);
});
