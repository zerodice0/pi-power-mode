import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { CharacterImageError, decodeImage } from "../custom-image.ts";
import { PngError, probePng, readPng } from "../png-guard.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Uint8Array = new Uint8Array(0)): Buffer {
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), body.length + 4);
	return out;
}

const u32 = (...values: number[]) => {
	const out = Buffer.alloc(values.length * 4);
	values.forEach((v, i) => out.writeUInt32BE(v, i * 4));
	return out;
};

const ihdr = (width: number, height: number, depth: number, ctype: number, interlace = 0) =>
	chunk("IHDR", Buffer.concat([u32(width, height), Buffer.from([depth, ctype, 0, 0, interlace])]));

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PASSES = [
	[0, 0, 8, 8],
	[0, 4, 8, 8],
	[4, 0, 8, 4],
	[0, 2, 4, 4],
	[2, 0, 4, 2],
	[0, 1, 2, 2],
	[1, 0, 2, 1],
];

/** Applies filter `type` to one row, the way an encoder does (inverse of the decoder). */
function filterRow(row: Uint8Array, prev: Uint8Array | undefined, type: number, pixelBytes: number): Buffer {
	const out = Buffer.alloc(row.length + 1);
	out[0] = type;
	for (let x = 0; x < row.length; x++) {
		const a = x >= pixelBytes ? row[x - pixelBytes]! : 0;
		const b = prev ? prev[x]! : 0;
		const c = prev && x >= pixelBytes ? prev[x - pixelBytes]! : 0;
		let predictor = 0;
		if (type === 1) predictor = a;
		else if (type === 2) predictor = b;
		else if (type === 3) predictor = (a + b) >> 1;
		else if (type === 4) {
			const p = a + b - c;
			const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
			predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
		}
		out[x + 1] = (row[x]! - predictor) & 255;
	}
	return out;
}

/** Reads sample `index` (of `bits` bits) from a packed row. */
const getSample = (row: Uint8Array, index: number, bits: number) => (row[(index * bits) >> 3]! >> (8 - bits - ((index * bits) & 7))) & ((1 << bits) - 1);

/**
 * Raw (not yet deflated) image data for a canvas given as packed rows: cut into Adam7 passes when `interlace` is 1, and
 * with every row using a different filter type in turn.
 */
function rawData(rows: Uint8Array[], width: number, height: number, bits: number, interlace: number, filterShift = 0): Buffer {
	const pixelBytes = Math.max(1, bits >> 3);
	const encodeImage = (image: Uint8Array[]) => {
		const out: Buffer[] = [];
		image.forEach((row, y) => out.push(filterRow(row, image[y - 1], (y + filterShift) % 5, pixelBytes)));
		return out;
	};
	if (!interlace) return Buffer.concat(encodeImage(rows));
	const parts: Buffer[] = [];
	for (const [row0, col0, rowStep, colStep] of PASSES as [number, number, number, number][]) {
		const sub: Uint8Array[] = [];
		for (let y = row0; y < height; y += rowStep) {
			const packed = new Uint8Array(Math.ceil((Math.ceil((width - col0) / colStep) * bits) / 8));
			let n = 0;
			for (let x = col0; x < width; x += colStep, n++) {
				if (bits >= 8) packed.set(rows[y]!.subarray((x * bits) >> 3, ((x + 1) * bits) >> 3), (n * bits) >> 3);
				else packed[(n * bits) >> 3] |= getSample(rows[y]!, x, bits) << (8 - bits - ((n * bits) & 7));
			}
			sub.push(packed);
		}
		if (sub.length && sub[0]!.length) parts.push(...encodeImage(sub));
	}
	return Buffer.concat(parts);
}

/** A deterministic canvas of packed rows with every sample in range. */
function pattern(width: number, height: number, bits: number): Uint8Array[] {
	const bpl = Math.ceil((width * bits) / 8);
	return Array.from({ length: height }, (_, y) => Uint8Array.from({ length: bpl }, (_, i) => (y * 53 + i * 29 + 7) & 255));
}

function still(width: number, height: number, depth: number, ctype: number, interlace: number, extra: Buffer[] = [], rows?: Uint8Array[]): { png: Buffer; rows: Uint8Array[] } {
	const bits = CHANNELS[ctype]! * depth;
	const image = rows ?? pattern(width, height, bits);
	const png = Buffer.concat([SIGNATURE, ihdr(width, height, depth, ctype, interlace), ...extra, chunk("IDAT", deflateSync(rawData(image, width, height, bits, interlace))), chunk("IEND")]);
	return { png, rows: image };
}

const rgbaOf = (image: { frames: { rgba: Uint8Array }[] }, frame = 0) => [...image.frames[frame]!.rgba];

// ---- standard inputs decode correctly ----

test("8-bit RGBA decodes exactly, with every filter type, plain and interlaced", async () => {
	for (const interlace of [0, 1]) {
		const { png, rows } = still(9, 9, 8, 6, interlace);
		const image = await decodeImage(png);
		assert.equal(image.frames.length, 1);
		assert.deepEqual(rgbaOf(image), rows.flatMap((r) => [...r]), `interlace ${interlace}`);
	}
});

/** Deterministic noise, so that no filter can win by a lucky pattern. */
function noise(width: number, height: number, bits: number, seed: number): Uint8Array[] {
	let state = seed;
	const bpl = Math.ceil((width * bits) / 8);
	// The unused bits at the end of a row are zero: de-interlacing does not carry them over.
	const used = (width * bits) & 7;
	return Array.from({ length: height }, () => {
		const row = Uint8Array.from({ length: bpl }, () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state >>> 24;
		});
		if (used) row[bpl - 1]! &= 0xff << (8 - used);
		return row;
	});
}

test("every filter type restores the exact bytes on every row, the first one included, at every pixel size", async () => {
	const cases = [
		{ depth: 1, ctype: 0 },
		{ depth: 4, ctype: 0 },
		{ depth: 8, ctype: 0 },
		{ depth: 16, ctype: 0 },
		{ depth: 8, ctype: 4 },
		{ depth: 8, ctype: 2 },
		{ depth: 8, ctype: 6 },
		{ depth: 16, ctype: 2 },
		{ depth: 16, ctype: 4 },
		{ depth: 16, ctype: 6 },
	];
	// Widths of one pixel (a row as short as its pixel), a few pixels and one long enough to leave the first pixel behind.
	for (const { depth, ctype } of cases) {
		for (const [width, height] of [[1, 6], [3, 7], [37, 6]] as const) {
			const bits = CHANNELS[ctype]! * depth;
			const rows = noise(width, height, bits, depth * 31 + ctype);
			const expected = Buffer.concat(rows);
			for (const interlace of [0, 1]) {
				for (let shift = 0; shift < 5; shift++) {
					const png = Buffer.concat([SIGNATURE, ihdr(width, height, depth, ctype, interlace), chunk("IDAT", deflateSync(rawData(rows, width, height, bits, interlace, shift))), chunk("IEND")]);
					const image = await readPng(png, () => {});
					assert.ok(Buffer.from(image.data).equals(expected), `depth ${depth} color type ${ctype} ${width}x${height} interlace ${interlace} filter shift ${shift}`);
				}
			}
		}
	}
});

test("a filtered image decodes the same in an APNG frame as on its own", async () => {
	const rows = noise(16, 9, 32, 5);
	const frame = (type: string, prefix: Buffer, data: Buffer) => chunk(type, Buffer.concat([prefix, deflateSync(data)]));
	const control = (sequence: number) => chunk("fcTL", Buffer.concat([u32(sequence, 16, 9, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0])]));
	const apng = Buffer.concat([
		SIGNATURE,
		ihdr(16, 9, 8, 6),
		chunk("acTL", u32(2, 0)),
		control(0),
		chunk("IDAT", deflateSync(rawData(rows, 16, 9, 32, 0, 0))),
		control(1),
		frame("fdAT", u32(2), rawData(rows, 16, 9, 32, 0, 3)),
		chunk("IEND"),
	]);
	const image = await readPng(apng, () => {});
	assert.equal(image.frames.length, 2);
	for (const f of image.frames) assert.ok(Buffer.from(f.data).equals(Buffer.concat(rows)));
});

test("interlaced images keep their pixels at every bit depth and color type", async () => {
	const palette = chunk("PLTE", Buffer.from(Array.from({ length: 16 * 3 }, (_, i) => (i * 17) & 255)));
	const cases: { depth: number; ctype: number; extra?: Buffer[] }[] = [
		{ depth: 1, ctype: 0 },
		{ depth: 2, ctype: 0 },
		{ depth: 4, ctype: 0 },
		{ depth: 8, ctype: 0 },
		{ depth: 8, ctype: 2 },
		{ depth: 4, ctype: 3, extra: [palette] },
		{ depth: 8, ctype: 4 },
	];
	for (const { depth, ctype, extra } of cases) {
		const plain = await decodeImage(still(11, 7, depth, ctype, 0, extra).png);
		const bits = CHANNELS[ctype]! * depth;
		// Same pixels, once interlaced and once not.
		const rows = pattern(11, 7, bits);
		const woven = await decodeImage(still(11, 7, depth, ctype, 1, extra, rows).png);
		const flat = await decodeImage(still(11, 7, depth, ctype, 0, extra, rows).png);
		assert.deepEqual(rgbaOf(woven), rgbaOf(flat), `depth ${depth} color type ${ctype}`);
		assert.equal(plain.frames[0]!.width, 11);
	}
});

test("a 1-bit interlaced gray image decodes to the right black and white pixels", async () => {
	// 10x2 pixels: row 0 alternates, row 1 is the opposite.
	const rows = [Uint8Array.from([0b10101010, 0b10000000]), Uint8Array.from([0b01010101, 0b01000000])];
	const image = await decodeImage(still(10, 2, 1, 0, 1, [], rows).png);
	const gray = Array.from({ length: 20 }, (_, i) => image.frames[0]!.rgba[i * 4]);
	assert.deepEqual(gray, [255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255]);
});

test("16-bit RGB with a tRNS color becomes transparent only at that color", async () => {
	const rows = [Uint8Array.from([0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x20, 0x00, 0x30, 0x00])];
	const trns = chunk("tRNS", Buffer.from([0xff, 0x00, 0x00, 0x00, 0x00, 0x00]));
	const image = await decodeImage(still(2, 1, 16, 2, 0, [trns], rows).png);
	assert.deepEqual(rgbaOf(image), [0xff, 0, 0, 0, 0x10, 0x20, 0x30, 255]);
});

test("palette transparency is kept", async () => {
	const plte = chunk("PLTE", Buffer.from([255, 0, 0, 0, 255, 0]));
	const trns = chunk("tRNS", Buffer.from([128]));
	const image = await decodeImage(still(2, 1, 8, 3, 0, [plte, trns], [Uint8Array.from([0, 1])]).png);
	assert.deepEqual(rgbaOf(image), [255, 0, 0, 128, 0, 255, 0, 255]);
});

test("metadata chunks are dropped, including a text chunk without a terminator", async () => {
	const rows = pattern(3, 3, 32);
	const bits = 32;
	const bomb = Buffer.alloc(64, 0x41);
	const png = Buffer.concat([
		SIGNATURE,
		ihdr(3, 3, 8, 6),
		chunk("tEXt", bomb), // no zero byte: upng-js loops forever on this
		chunk("iTXt", bomb),
		chunk("zTXt", bomb),
		chunk("iCCP", bomb),
		chunk("hIST", Buffer.alloc(4)), // upng-js reads the palette that does not exist
		chunk("IDAT", deflateSync(rawData(rows, 3, 3, bits, 0))),
		chunk("tEXt", bomb),
		chunk("IEND"),
	]);
	const image = await decodeImage(png);
	assert.deepEqual(rgbaOf(image), rows.flatMap((r) => [...r]));
});

test("an IDAT split over several chunks decodes, and bytes after IEND are ignored", async () => {
	const rows = pattern(4, 4, 32);
	const z = deflateSync(rawData(rows, 4, 4, 32, 0));
	const png = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", z.subarray(0, 10)), chunk("IDAT", z.subarray(10)), chunk("IEND"), Buffer.from("trailing garbage")]);
	assert.deepEqual(rgbaOf(await decodeImage(png)), rows.flatMap((r) => [...r]));
});

// ---- APNG ----

function apng(width: number, height: number, frames: { x: number; y: number; w: number; h: number; rgba: number[]; dispose?: number; blend?: number }[], options: { defaultImage?: boolean; interlace?: number } = {}): Buffer {
	const interlace = options.interlace ?? 0;
	const parts = [SIGNATURE, ihdr(width, height, 8, 6, interlace), chunk("acTL", u32(frames.length, 0))];
	let seq = 0;
	const rowsOf = (f: (typeof frames)[number]) => Array.from({ length: f.h }, (_, y) => Uint8Array.from(f.rgba.slice(y * f.w * 4, (y + 1) * f.w * 4)));
	const control = (f: (typeof frames)[number]) =>
		chunk("fcTL", Buffer.concat([u32(seq++, f.w, f.h, f.x, f.y), Buffer.from([0, 1, 0, 10, f.dispose ?? 0, f.blend ?? 0])]));
	frames.forEach((f, i) => {
		const z = deflateSync(rawData(rowsOf(f), f.w, f.h, 32, interlace));
		if (i === 0 && options.defaultImage === false) {
			// A default image that is not a frame: a different picture first, then every frame in fdAT.
			parts.push(chunk("IDAT", deflateSync(rawData(Array.from({ length: height }, () => new Uint8Array(width * 4).fill(9)), width, height, 32, interlace))));
		}
		if (i === 0 && options.defaultImage !== false) {
			parts.push(control(f), chunk("IDAT", z));
		} else {
			parts.push(control(f), chunk("fdAT", Buffer.concat([u32(seq++), z])));
		}
	});
	parts.push(chunk("IEND"));
	return Buffer.concat(parts);
}

const solid = (w: number, h: number, color: number[]) => Array.from({ length: w * h }, () => color).flat();
const pixelAt = (frame: { width: number; rgba: Uint8Array }, x: number, y: number) => [...frame.rgba.subarray((y * frame.width + x) * 4, (y * frame.width + x) * 4 + 4)];

test("an APNG with a sub-rectangle frame composites it at the right place, plain and interlaced", async () => {
	for (const interlace of [0, 1]) {
		const image = await decodeImage(
			apng(8, 8, [
				{ x: 0, y: 0, w: 8, h: 8, rgba: solid(8, 8, [255, 0, 0, 255]) },
				{ x: 3, y: 2, w: 3, h: 2, rgba: solid(3, 2, [0, 0, 255, 255]) },
			], { interlace }),
		);
		assert.equal(image.frames.length, 2);
		assert.deepEqual(pixelAt(image.frames[1]!, 3, 2), [0, 0, 255, 255], `interlace ${interlace}`);
		assert.deepEqual(pixelAt(image.frames[1]!, 5, 3), [0, 0, 255, 255]);
		assert.deepEqual(pixelAt(image.frames[1]!, 2, 2), [255, 0, 0, 255]);
		assert.deepEqual(pixelAt(image.frames[1]!, 6, 3), [255, 0, 0, 255]);
	}
});

test("an APNG whose default image is not part of the animation uses the first frame's own data", async () => {
	const image = await decodeImage(
		apng(4, 4, [
			{ x: 0, y: 0, w: 4, h: 4, rgba: solid(4, 4, [0, 255, 0, 255]) },
			{ x: 0, y: 0, w: 4, h: 4, rgba: solid(4, 4, [0, 0, 255, 255]) },
		], { defaultImage: false }),
	);
	assert.equal(image.frames.length, 2);
	assert.deepEqual(pixelAt(image.frames[0]!, 1, 1), [0, 255, 0, 255]);
	assert.deepEqual(pixelAt(image.frames[1]!, 1, 1), [0, 0, 255, 255]);
});

test("an APNG with a separate poster may start with a frame smaller than the canvas", async () => {
	const image = await decodeImage(
		apng(4, 4, [
			{ x: 1, y: 1, w: 2, h: 2, rgba: solid(2, 2, [0, 0, 255, 255]) },
			{ x: 0, y: 0, w: 4, h: 4, rgba: solid(4, 4, [255, 0, 0, 255]) },
		], { defaultImage: false }),
	);
	assert.equal(image.frames.length, 2);
	assert.deepEqual(pixelAt(image.frames[0]!, 1, 1), [0, 0, 255, 255]);
	assert.deepEqual(pixelAt(image.frames[0]!, 0, 0), [0, 0, 0, 0]);
	assert.deepEqual(pixelAt(image.frames[1]!, 0, 0), [255, 0, 0, 255]);
});

test("the same works for an RGB APNG without alpha, whose first frame is a sub-rectangle", async () => {
	const rows = (w: number, h: number, rgb: number[]) => Array.from({ length: h }, () => Uint8Array.from(Array.from({ length: w }, () => rgb).flat()));
	const control = (seq: number, w: number, h: number, x: number, y: number) => chunk("fcTL", Buffer.concat([u32(seq, w, h, x, y), Buffer.from([0, 1, 0, 10, 0, 0])]));
	const png = Buffer.concat([
		SIGNATURE,
		ihdr(4, 4, 8, 2),
		chunk("acTL", u32(2, 0)),
		chunk("IDAT", deflateSync(rawData(rows(4, 4, [9, 9, 9]), 4, 4, 24, 0))),
		control(0, 2, 2, 2, 0),
		chunk("fdAT", Buffer.concat([u32(1), deflateSync(rawData(rows(2, 2, [0, 255, 0]), 2, 2, 24, 0))])),
		control(2, 4, 4, 0, 0),
		chunk("fdAT", Buffer.concat([u32(3), deflateSync(rawData(rows(4, 4, [7, 7, 7]), 4, 4, 24, 0))])),
		chunk("IEND"),
	]);
	const image = await decodeImage(png);
	assert.deepEqual(pixelAt(image.frames[0]!, 2, 0), [0, 255, 0, 255]);
	assert.deepEqual(pixelAt(image.frames[0]!, 0, 0), [0, 0, 0, 0]);
	assert.deepEqual(pixelAt(image.frames[1]!, 0, 0), [7, 7, 7, 255]);
});

test("an APNG whose first frame asks to be disposed to the previous frame still decodes", async () => {
	const image = await decodeImage(
		apng(2, 2, [
			{ x: 0, y: 0, w: 2, h: 2, rgba: solid(2, 2, [1, 2, 3, 255]), dispose: 2 },
			{ x: 0, y: 0, w: 2, h: 2, rgba: solid(2, 2, [4, 5, 6, 255]) },
		]),
	);
	assert.equal(image.frames.length, 2);
	assert.deepEqual(pixelAt(image.frames[0]!, 0, 0), [1, 2, 3, 255]);
});

test("an APNG frame outside the canvas is refused before its data is inflated", async () => {
	for (const f of [
		{ x: 6, y: 0, w: 4, h: 2 },
		{ x: 0, y: 7, w: 2, h: 2 },
		{ x: 0xffffffff, y: 0, w: 1, h: 1 },
		{ x: 0, y: 0, w: 0xffffffff, h: 1 },
	]) {
		const png = apng(8, 8, [{ x: 0, y: 0, w: 8, h: 8, rgba: solid(8, 8, [1, 1, 1, 255]) }, { ...f, rgba: solid(1, 1, [0, 0, 0, 255]) }]);
		await assert.rejects(decodeImage(png), /frame 2 lies outside the 8x8 canvas/, JSON.stringify(f));
	}
});

test("an APNG whose first frame does not cover the canvas is refused", async () => {
	const png = apng(8, 8, [{ x: 1, y: 1, w: 4, h: 4, rgba: solid(4, 4, [1, 1, 1, 255]) }]);
	await assert.rejects(decodeImage(png), /first frame does not cover the whole canvas/);
});

test("an APNG with an unknown dispose method is refused", async () => {
	const png = apng(2, 2, [{ x: 0, y: 0, w: 2, h: 2, rgba: solid(2, 2, [1, 1, 1, 255]), dispose: 7 }]);
	await assert.rejects(decodeImage(png), /unknown dispose or blend/);
});

// ---- limits and malformed files ----

test("data that inflates to more than the headers allow is refused, even by one byte", async () => {
	// A 4x4 RGBA image takes 4 * (1 + 16) = 68 bytes.
	for (const extra of [1, 100, 70_000]) {
		const png = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", deflateSync(Buffer.alloc(68 + extra))), chunk("IEND")]);
		await assert.rejects(decodeImage(png), (error: unknown) => error instanceof CharacterImageError && /inflates to more than the 68 bytes/.test(error.message), `extra ${extra}`);
	}
	await decodeImage(Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", deflateSync(Buffer.alloc(68))), chunk("IEND")]));
});

test("the same holds for the data of an APNG frame and of an interlaced image", async () => {
	const png = Buffer.concat([
		SIGNATURE,
		ihdr(4, 4, 8, 6),
		chunk("acTL", u32(2, 0)),
		chunk("fcTL", Buffer.concat([u32(0, 4, 4, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0])])),
		chunk("IDAT", deflateSync(rawData(pattern(4, 4, 32), 4, 4, 32, 0))),
		chunk("fcTL", Buffer.concat([u32(1, 1, 1, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0])])),
		chunk("fdAT", Buffer.concat([u32(2), deflateSync(Buffer.alloc(6))])),
		chunk("IEND"),
	]);
	await assert.rejects(decodeImage(png), /frame 2 inflates to more than the 5 bytes/);
	const woven = Buffer.concat([SIGNATURE, ihdr(1, 1, 8, 6, 1), chunk("IDAT", deflateSync(Buffer.alloc(6))), chunk("IEND")]);
	await assert.rejects(decodeImage(woven), /inflates to more than the 5 bytes/);
});

test("data that is too short, corrupt or missing is refused", async () => {
	const short = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", deflateSync(Buffer.alloc(30))), chunk("IEND")]);
	await assert.rejects(decodeImage(short), /is 30 bytes, expected 68/);
	const corrupt = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", Buffer.from("not zlib data at all")), chunk("IEND")]);
	await assert.rejects(decodeImage(corrupt), /is corrupt/);
	const none = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IEND")]);
	await assert.rejects(decodeImage(none), CharacterImageError);
});

test("a bad filter type is refused, plain and interlaced", async () => {
	const raw = Buffer.alloc(5);
	raw[0] = 9;
	for (const interlace of [0, 1]) {
		const png = Buffer.concat([SIGNATURE, ihdr(1, 1, 8, 6, interlace), chunk("IDAT", deflateSync(raw)), chunk("IEND")]);
		await assert.rejects(decodeImage(png), /unknown filter type 9/);
	}
});

test("a file without the full PNG signature is refused by the guard", async () => {
	const { png } = still(2, 2, 8, 6, 0);
	const bad = Buffer.from(png);
	bad[5] = 0x00;
	await assert.rejects(readPng(bad, () => {}), /signature is wrong/);
	await assert.rejects(readPng(png.subarray(0, 5), () => {}), /signature is wrong/);
});

test("thousands of tiny IDAT chunks decode, and IDAT chunks interrupted by frame data are refused", async () => {
	const rows = pattern(64, 64, 32);
	const z = deflateSync(rawData(rows, 64, 64, 32, 0));
	const tiny: Buffer[] = [];
	for (let i = 0; i < z.length; i += 3) tiny.push(chunk("IDAT", z.subarray(i, i + 3)));
	const png = Buffer.concat([SIGNATURE, ihdr(64, 64, 8, 6), ...tiny, chunk("IEND")]);
	assert.deepEqual(rgbaOf(await decodeImage(png)), rows.flatMap((r) => [...r]));
	const frameControl = chunk("fcTL", Buffer.concat([u32(0, 64, 64, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0])]));
	const split = Buffer.concat([
		SIGNATURE,
		ihdr(64, 64, 8, 6),
		chunk("acTL", u32(1, 0)),
		chunk("IDAT", z.subarray(0, 20)),
		frameControl,
		chunk("fdAT", Buffer.concat([u32(1), z.subarray(0, 20)])),
		chunk("IDAT", z.subarray(20)),
		chunk("IEND"),
	]);
	await assert.rejects(decodeImage(split), /not consecutive/);
});

test("1-bit gray rows whose width is not a multiple of 8 decode row by row", async () => {
	const rows = [Uint8Array.from([0b10101010, 0b10000000]), Uint8Array.from([0b01010101, 0b01000000])];
	const image = await decodeImage(still(10, 2, 1, 0, 0, [], rows).png);
	const gray = Array.from({ length: 20 }, (_, i) => image.frames[0]!.rgba[i * 4]);
	assert.deepEqual(gray, [255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255]);
});

test("a gray tRNS value makes only that gray level transparent at a low bit depth", async () => {
	const trns = chunk("tRNS", Buffer.from([0, 2]));
	const image = await decodeImage(still(4, 1, 2, 0, 0, [trns], [Uint8Array.from([0b00011011])]).png);
	assert.deepEqual(rgbaOf(image), [0, 0, 0, 255, 85, 85, 85, 255, 170, 170, 170, 0, 255, 255, 255, 255]);
});

test("an APNG with more frame control chunks than the frame limit stops the walk", async () => {
	const parts = [SIGNATURE, ihdr(1, 1, 8, 6), chunk("acTL", u32(1, 0))];
	for (let i = 0; i < 10; i++) parts.push(chunk("fcTL", Buffer.alloc(26)));
	parts.push(chunk("IEND"));
	await assert.rejects(readPng(Buffer.concat(parts), () => {}, 5), /too many frames/);
});

test("a chunk that claims more bytes than the file holds, or a missing IEND, is refused", async () => {
	const lying = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), u32(0xfffffff0), Buffer.from("IDAT")]);
	await assert.rejects(decodeImage(lying), /ends before the end chunk/);
	const z = deflateSync(rawData(pattern(4, 4, 32), 4, 4, 32, 0));
	const noEnd = Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), chunk("IDAT", z)]);
	await assert.rejects(decodeImage(noEnd), /ends before the end chunk/);
	// The probe does not run past the end of the file either.
	assert.deepEqual(probePng(lying), { width: 4, height: 4, frames: 1 });
});

test("unsupported headers are refused: color type and depth, methods, missing palette, duplicated header", async () => {
	const z = chunk("IDAT", deflateSync(Buffer.alloc(100)));
	const end = chunk("IEND");
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 5), z, end])), /unsupported color type 5 with bit depth 8/);
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(4, 4, 16, 3), z, end])), /unsupported color type 3 with bit depth 16/);
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6, 2), z, end])), /unsupported interlace method/);
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(2, 1, 8, 3), z, end])), /palette is missing/);
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(4, 4, 8, 6), ihdr(4, 4, 8, 6), z, end])), /more than one header/);
	await assert.rejects(readPng(Buffer.concat([SIGNATURE, z, end]), () => {}), /header chunk is missing/);
	await assert.rejects(decodeImage(Buffer.concat([SIGNATURE, ihdr(2, 1, 8, 3), chunk("PLTE", Buffer.alloc(4)), z, end])), /palette has the wrong size/);
});

test("readPng runs the limit check with the real frame count before inflating anything", async () => {
	const seen: number[][] = [];
	const png = apng(2, 2, [
		{ x: 0, y: 0, w: 2, h: 2, rgba: solid(2, 2, [1, 1, 1, 255]) },
		{ x: 0, y: 0, w: 2, h: 2, rgba: solid(2, 2, [2, 2, 2, 255]) },
	]);
	const clean = await readPng(png, (w, h, n) => {
		seen.push([w, h, n]);
	});
	assert.deepEqual(seen, [[2, 2, 2]]);
	assert.equal(clean.frames.length, 2);
	assert.equal(clean.tabs.acTL?.num_frames, 2);
	await assert.rejects(
		readPng(png, () => {
			throw new PngError("stop");
		}),
		/stop/,
	);
});

test("an acTL without frame control chunks is a still image", async () => {
	const rows = pattern(2, 2, 32);
	const png = Buffer.concat([SIGNATURE, ihdr(2, 2, 8, 6), chunk("acTL", u32(3, 0)), chunk("IDAT", deflateSync(rawData(rows, 2, 2, 32, 0))), chunk("IEND")]);
	const image = await decodeImage(png);
	assert.equal(image.frames.length, 1);
	assert.deepEqual(rgbaOf(image), rows.flatMap((r) => [...r]));
});
