import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import webpmux from "node-webpmux";
import { readBounded, readBoundedFile } from "../bounded-file.ts";
import { LIMITS, decodeImage, loadImageFile } from "../custom-image.ts";

const root = mkdtempSync(join(tmpdir(), "pm-bounds-"));
after(() => rmSync(root, { recursive: true, force: true }));
const tmp = () => mkdtempSync(join(root, "case-"));

// ---- reading files ----

test("readBounded reads a file that fits and refuses one over the limit", async () => {
	const dir = tmp();
	const path = join(dir, "five.bin");
	writeFileSync(path, "hello");
	assert.equal((await readBoundedFile(path, 5)).toString(), "hello");
	await assert.rejects(readBoundedFile(path, 4), /file is too large \(5 bytes, at most 4\)/);
	await assert.rejects(readBoundedFile(join(dir, "none"), 5), /cannot read the file/);
	await assert.rejects(readBoundedFile(dir, 5), /not a file/);
});

test("readBounded stops at the size the handle reported, so a file that grows after the size check is refused", async () => {
	let reads = 0;
	const growing = {
		stat: async () => ({ isFile: () => true, size: 10 }),
		read: async (buffer: Uint8Array, offset: number, length: number) => {
			reads++;
			// Always has more to give, as a file that keeps growing would.
			buffer.fill(1, offset, offset + length);
			return { bytesRead: length };
		},
	};
	await assert.rejects(readBounded(growing, 1000), /changed while it was being read/);
	// Never asked for more than the reported size plus the spare byte.
	assert.equal(reads, 1);
	const shrinking = {
		stat: async () => ({ isFile: () => true, size: 10 }),
		read: async (buffer: Uint8Array, offset: number) => {
			if (offset > 0) return { bytesRead: 0 };
			buffer.fill(2, 0, 4);
			return { bytesRead: 4 };
		},
	};
	assert.equal((await readBounded(shrinking, 1000)).length, 4);
});

test("loadImageFile refuses a file over the byte limit without reading it", async () => {
	const path = join(tmp(), "huge.gif");
	writeFileSync(path, "GIF89a");
	truncateSync(path, LIMITS.fileBytes + 1);
	await assert.rejects(loadImageFile(path), /file is too large/);
});

test("loadImageFile does not hang on a FIFO", async (t) => {
	const path = join(tmp(), "pipe.gif");
	try {
		execFileSync("mkfifo", [path]);
	} catch {
		t.skip("mkfifo is not available");
		return;
	}
	await assert.rejects(loadImageFile(path), /not a file/);
});

// ---- GIF frame rectangles ----

const le16 = (n: number) => [n & 255, n >> 8];

/** A GIF whose frames are each one pixel of colour index 1 stretched to the given rectangle (the data is not read when the rectangle is refused). */
function buildGif(width: number, height: number, frames: { x: number; y: number; w: number; h: number }[]): Buffer {
	const bytes = [...Buffer.from("GIF89a"), ...le16(width), ...le16(height), 0x80, 0, 0, 0, 0, 0, 255, 0, 0];
	for (const f of frames) {
		bytes.push(0x2c, ...le16(f.x), ...le16(f.y), ...le16(f.w), ...le16(f.h), 0);
		// Minimum code size 2, then clear (4), index 1, end (5) as 3-bit codes.
		bytes.push(2, 2, 0x4c, 0x01, 0);
	}
	bytes.push(0x3b);
	return Buffer.from(bytes);
}

test("a GIF with frames inside the canvas decodes", async () => {
	const image = await decodeImage(buildGif(4, 4, [{ x: 3, y: 3, w: 1, h: 1 }, { x: 0, y: 0, w: 1, h: 1 }]));
	assert.equal(image.frames.length, 2);
	const p = (3 * 4 + 3) * 4;
	assert.deepEqual([...image.frames[0]!.rgba.subarray(p, p + 4)], [255, 0, 0, 255]);
});

test("a GIF frame that sticks out of the canvas is refused before anything is decoded", async () => {
	const cases = [
		{ x: 4, y: 0, w: 1, h: 1 },
		{ x: 3, y: 3, w: 2, h: 1 },
		{ x: 0, y: 0, w: 5, h: 4 },
		{ x: 0, y: 0, w: 0, h: 1 },
	];
	for (const frame of cases) {
		await assert.rejects(decodeImage(buildGif(4, 4, [{ x: 0, y: 0, w: 1, h: 1 }, frame])), /frame 2 lies outside the 4x4 canvas/, JSON.stringify(frame));
	}
});

// ---- WebP header against compressed data ----

const { Image } = webpmux;

async function losslessStill(width: number, height: number): Promise<Buffer> {
	await Image.initLib();
	const img = await Image.getEmptyImage();
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	await img.setImageData(rgba, { width, height, lossless: 9, exact: true });
	return img.save(null);
}

/** Wraps the single image chunk of a simple WebP in a VP8X header that claims `width` x `height`. */
function withVp8x(simple: Buffer, width: number, height: number): Buffer {
	const chunk = simple.subarray(12);
	const vp8x = Buffer.alloc(18);
	vp8x.write("VP8X", 0);
	vp8x.writeUInt32LE(10, 4);
	vp8x.writeUIntLE(width - 1, 12, 3);
	vp8x.writeUIntLE(height - 1, 15, 3);
	const out = Buffer.concat([Buffer.alloc(12), vp8x, chunk]);
	out.write("RIFF", 0);
	out.writeUInt32LE(out.length - 8, 4);
	out.write("WEBP", 8);
	return out;
}

test("a still WebP whose VP8X size matches its data decodes", async () => {
	const image = await decodeImage(withVp8x(await losslessStill(16, 16), 16, 16));
	assert.equal(image.frames.length, 1);
	assert.equal(image.frames[0]!.width, 16);
});

test("a still WebP whose VP8X size differs from its compressed data is refused", async () => {
	await assert.rejects(decodeImage(withVp8x(await losslessStill(16, 16), 4, 4)), /header says 4x4 but the image data is 16x16/);
	await assert.rejects(decodeImage(withVp8x(await losslessStill(4, 4), 16, 16)), /header says 16x16 but the image data is 4x4/);
});

test("the frame pixel limit applies to the WebP bitstream as well as VP8X", async () => {
	const simple = await losslessStill(4, 4);
	const forged = Buffer.from(withVp8x(simple, 1, 1));
	// VP8L payload starts after RIFF (12) + VP8X chunk (18) + chunk header (8); byte 0 is the signature.
	const header = forged.readUInt32LE(12 + 18 + 8 + 1);
	forged.writeUInt32LE(((header & ~0x0fffffff) | 2048 | (2048 << 14)) >>> 0, 12 + 18 + 8 + 1);
	await assert.rejects(decodeImage(forged), /image is too large \(2049x2049/);
});

async function animatedWebp(canvas: number, frame: { width: number; height: number }): Promise<Buffer> {
	await Image.initLib();
	const img = await Image.getEmptyImage();
	await img.setImageData(Buffer.alloc(frame.width * frame.height * 4, 0xff), { width: frame.width, height: frame.height, lossless: 9, exact: true });
	return Image.save(null, { width: canvas, height: canvas, frames: [{ img, x: 0, y: 0, delay: 100, blend: false, dispose: false }] });
}

test("an animated WebP frame whose ANMF size differs from its compressed data is refused", async () => {
	const ok = await animatedWebp(32, { width: 8, height: 6 });
	assert.equal((await decodeImage(ok)).frames.length, 1);
	const forged = Buffer.from(ok);
	const anmf = forged.indexOf("ANMF");
	assert.ok(anmf > 0);
	// Payload layout: x(3) y(3) width-1(3) height-1(3) ...; claim 24x24, which still fits the 32x32 canvas.
	forged.writeUIntLE(23, anmf + 8 + 6, 3);
	forged.writeUIntLE(23, anmf + 8 + 9, 3);
	await assert.rejects(decodeImage(forged), /frame 1 header says 24x24 but its image data is 8x6/);
});
