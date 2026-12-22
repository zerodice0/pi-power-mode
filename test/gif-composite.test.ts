import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeImage } from "../custom-image.ts";
import { limitSizeCopy } from "../sprite.ts";

const PALETTE = [
	[255, 0, 0],
	[0, 255, 0],
	[0, 0, 255],
	[255, 255, 255],
];

type Frame = {
	x: number;
	y: number;
	w: number;
	h: number;
	/** Colour indices in logical row-major order. */
	indices: number[];
	interlaced?: boolean;
	disposal?: number;
	transparent?: number;
};

const le16 = (n: number) => [n & 255, n >> 8];

/** Rows of a frame in the order the stream stores them. */
function rowOrder(h: number, interlaced: boolean): number[] {
	if (!interlaced) return Array.from({ length: h }, (_, y) => y);
	const rows: number[] = [];
	for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]] as const) for (let y = start; y < h; y += step) rows.push(y);
	return rows;
}

/** Two-bit LZW with a clear code every two pixels, so the code size never grows past three bits. */
function lzw(indices: number[]): number[] {
	const bits: number[] = [];
	const put = (code: number) => {
		for (let i = 0; i < 3; i++) bits.push((code >> i) & 1);
	};
	for (let i = 0; i < indices.length; i += 2) {
		put(4);
		put(indices[i]!);
		if (i + 1 < indices.length) put(indices[i + 1]!);
	}
	put(5);
	const bytes: number[] = [];
	for (let i = 0; i < bits.length; i += 8) {
		let b = 0;
		for (let j = 0; j < 8; j++) b |= (bits[i + j] ?? 0) << j;
		bytes.push(b);
	}
	const blocks: number[] = [];
	for (let i = 0; i < bytes.length; i += 255) {
		const chunk = bytes.slice(i, i + 255);
		blocks.push(chunk.length, ...chunk);
	}
	return [2, ...blocks, 0];
}

function buildGif(width: number, height: number, frames: Frame[]): Buffer {
	const out = [...Buffer.from("GIF89a"), ...le16(width), ...le16(height), 0x81, 0, 0, ...PALETTE.flat()];
	for (const f of frames) {
		const trans = f.transparent;
		out.push(0x21, 0xf9, 4, ((f.disposal ?? 0) << 2) | (trans === undefined ? 0 : 1), ...le16(5), trans ?? 0, 0);
		out.push(0x2c, ...le16(f.x), ...le16(f.y), ...le16(f.w), ...le16(f.h), f.interlaced ? 0x40 : 0);
		const stream: number[] = [];
		for (const y of rowOrder(f.h, f.interlaced === true)) for (let x = 0; x < f.w; x++) stream.push(f.indices[y * f.w + x]!);
		out.push(...lzw(stream));
	}
	out.push(0x3b);
	return Buffer.from(out);
}

const pixel = (rgba: Uint8Array, width: number, x: number, y: number) => Array.from(rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

test("a GIF frame is composed over the canvas, skipping the transparent index", async () => {
	const image = await decodeImage(
		buildGif(4, 4, [
			{ x: 0, y: 0, w: 4, h: 4, indices: new Array(16).fill(0) },
			// Index 3 is transparent, so only the two green pixels replace the red ones.
			{ x: 1, y: 1, w: 2, h: 2, indices: [1, 3, 3, 1], transparent: 3 },
		]),
	);
	assert.equal(image.frames.length, 2);
	const second = image.frames[1]!.rgba;
	assert.deepEqual(pixel(second, 4, 1, 1), GREEN);
	assert.deepEqual(pixel(second, 4, 2, 1), RED);
	assert.deepEqual(pixel(second, 4, 1, 2), RED);
	assert.deepEqual(pixel(second, 4, 2, 2), GREEN);
	assert.deepEqual(pixel(second, 4, 0, 0), RED);
});

test("each GIF frame owns its pixels: later frames do not change earlier ones", async () => {
	const image = await decodeImage(
		buildGif(4, 4, [
			{ x: 0, y: 0, w: 4, h: 4, indices: new Array(16).fill(0) },
			{ x: 0, y: 0, w: 2, h: 2, indices: [2, 2, 2, 2] },
		]),
	);
	const [first, second] = image.frames;
	assert.deepEqual(pixel(first!.rgba, 4, 0, 0), RED);
	assert.deepEqual(pixel(second!.rgba, 4, 0, 0), BLUE);
	assert.notEqual(first!.rgba.buffer, second!.rgba.buffer);
	first!.rgba.fill(7);
	assert.deepEqual(pixel(second!.rgba, 4, 0, 0), BLUE);
});

test("GIF disposal 2 clears the frame's rectangle and disposal 3 restores the earlier canvas", async () => {
	const image = await decodeImage(
		buildGif(4, 2, [
			{ x: 0, y: 0, w: 4, h: 2, indices: new Array(8).fill(0) },
			{ x: 0, y: 0, w: 2, h: 2, indices: [1, 1, 1, 1], disposal: 2 },
			{ x: 2, y: 0, w: 2, h: 2, indices: [2, 2, 2, 2], disposal: 3 },
			{ x: 0, y: 0, w: 1, h: 1, indices: [3] },
		]),
	);
	const at = (frame: number, x: number, y: number) => pixel(image.frames[frame]!.rgba, 4, x, y);
	assert.deepEqual(at(1, 0, 0), GREEN);
	// Frame 2 sees the left half cleared by frame 1's disposal.
	assert.deepEqual(at(2, 0, 0), CLEAR);
	assert.deepEqual(at(2, 3, 1), BLUE);
	// Frame 3 sees the canvas as it was before frame 2 (red on the right, cleared on the left).
	assert.deepEqual(at(3, 3, 1), RED);
	assert.deepEqual(at(3, 1, 1), CLEAR);
	assert.deepEqual(at(3, 0, 0), [255, 255, 255, 255]);
});

test("an interlaced GIF sub-frame is put back in row order and stays inside its rectangle", async () => {
	const rows = [0, 1, 2, 0, 1, 2, 0, 1, 2];
	const indices = rows.flatMap((r) => [r, r]);
	const image = await decodeImage(buildGif(6, 12, [{ x: 2, y: 1, w: 2, h: 9, indices, interlaced: true }]));
	const rgba = image.frames[0]!.rgba;
	const colours = [RED, GREEN, BLUE];
	for (let y = 0; y < 12; y++) {
		for (let x = 0; x < 6; x++) {
			const inside = x >= 2 && x < 4 && y >= 1 && y < 10;
			assert.deepEqual(pixel(rgba, 6, x, y), inside ? colours[rows[y - 1]!]! : CLEAR, `${x},${y}`);
		}
	}
});

test("a tiny interlaced GIF sub-frame skips empty passes but still draws every row inside its rectangle", async () => {
	// The second interlace pass starts at row 4, so it is empty for all these frames.
	const colors = [RED, GREEN, BLUE];
	for (const [y, h] of [[0, 2], [1, 1], [3, 2], [0, 3], [5, 4]] as const) {
		const indices = Array.from({ length: 3 * h }, (_, i) => Math.floor(i / 3) % 3);
		const image = await decodeImage(buildGif(5, 12, [{ x: 1, y, w: 3, h, indices, interlaced: true }]));
		const rgba = image.frames[0]!.rgba;
		for (let py = 0; py < 12; py++) {
			for (let px = 0; px < 5; px++) {
				const inside = px >= 1 && px < 4 && py >= y && py < y + h;
				assert.deepEqual(pixel(rgba, 5, px, py), inside ? colors[(py - y) % 3] : CLEAR, `frame y=${y} h=${h} pixel ${px},${py}`);
			}
		}
	}
});

test("a GIF that is larger than 160 px is shrunk and every frame is its own buffer", async () => {
	const image = await decodeImage(
		buildGif(200, 100, [
			{ x: 0, y: 0, w: 200, h: 100, indices: new Array(20000).fill(0) },
			{ x: 0, y: 0, w: 200, h: 100, indices: new Array(20000).fill(2) },
		]),
	);
	assert.deepEqual(image.frames.map((f) => [f.width, f.height]), [[160, 80], [160, 80]]);
	assert.deepEqual(pixel(image.frames[0]!.rgba, 160, 80, 40), RED);
	assert.deepEqual(pixel(image.frames[1]!.rgba, 160, 80, 40), BLUE);
});

test("limitSizeCopy: a small image is copied, a large one is shrunk into a new buffer", () => {
	const small = { width: 2, height: 1, rgba: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) };
	const copy = limitSizeCopy(small, 160);
	assert.deepEqual([copy.width, copy.height, ...copy.rgba], [2, 1, 1, 2, 3, 4, 5, 6, 7, 8]);
	assert.notEqual(copy.rgba, small.rgba);
	copy.rgba[0] = 99;
	assert.equal(small.rgba[0], 1);
	const big = { width: 400, height: 200, rgba: new Uint8Array(400 * 200 * 4).fill(255) };
	const shrunk = limitSizeCopy(big, 160);
	assert.deepEqual([shrunk.width, shrunk.height], [160, 80]);
	assert.notEqual(shrunk.rgba, big.rgba);
	assert.equal(shrunk.rgba.length, 160 * 80 * 4);
});
