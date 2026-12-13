import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import omggif from "omggif";
import webpmux from "node-webpmux";
import { LIMITS, decodeImage } from "../custom-image.ts";
import { scanGif, scanWebp } from "../frame-scan.ts";

const { GifReader } = omggif;
const { Image } = webpmux;
const le16 = (n: number) => [n & 255, n >> 8];
const ascii = (s: string) => [...Buffer.from(s, "ascii")];

// ---- GIF ----

const FRAME_DATA = [2, 2, 0x4c, 0x01, 0];
const plainFrame = (local = false) => [0x2c, ...le16(0), ...le16(0), ...le16(1), ...le16(1), local ? 0x80 : 0, ...(local ? [0, 0, 0, 255, 255, 255] : []), ...FRAME_DATA];
const gce = [0x21, 0xf9, 4, 0x05, 10, 0, 1, 0];
const netscape = [0x21, 0xff, 0x0b, ...ascii("NETSCAPE2.0"), 3, 1, 0, 0, 0];
const comment = [0x21, 0xfe, 3, ...ascii("abc"), 2, ...ascii("de"), 0];
const otherApp = [0x21, 0xff, 0x0b, ...ascii("ABCDEFGHIJK"), 2, 1, 2, 0];
const gifHeader = (width = 4, height = 4) => [...ascii("GIF89a"), ...le16(width), ...le16(height), 0x80, 0, 0, 0, 0, 0, 255, 0, 0];

function gifOf(...parts: number[][]): Buffer {
	return Buffer.from([...gifHeader(), ...parts.flat()]);
}

test("scanGif counts the frames omggif finds, across extension blocks, local palettes and sub-blocks", () => {
	const gif = gifOf(netscape, comment, gce, plainFrame(), otherApp, gce, plainFrame(true), comment, plainFrame(), [0x3b]);
	const real = new GifReader(gif);
	assert.equal(real.numFrames(), 3);
	assert.deepEqual(scanGif(gif, 120), { width: 4, height: 4, frames: 3, exceeded: false });
	const fixture = readFileSync(new URL("./fixtures/anim.gif", import.meta.url));
	assert.equal(scanGif(fixture, 120).frames, new GifReader(fixture).numFrames());
});

test("scanGif agrees with omggif when the file is cut off in the middle of a frame", () => {
	const gif = gifOf(plainFrame(), plainFrame(), [0x3b]);
	// Cutting inside the second frame's data leaves omggif without a size byte to read, so it refuses the file.
	const cut = gif.subarray(0, gif.length - 4);
	assert.throws(() => new GifReader(cut), /Invalid block size/);
	assert.equal(scanGif(cut, 120).exceeded, false);
	// Without a trailer the library accepts the frames that ended cleanly, and so does the scan.
	const noTrailer = gif.subarray(0, gif.length - 1);
	assert.equal(new GifReader(noTrailer).numFrames(), 2);
	assert.equal(scanGif(noTrailer, 120).frames, 2);
});

test("scanGif stops after the limit and leaves malformed headers to omggif", () => {
	const many = gifOf(...Array.from({ length: 5000 }, () => plainFrame()), [0x3b]);
	assert.deepEqual(scanGif(many, 120), { width: 4, height: 4, frames: 121, exceeded: true });
	assert.equal(scanGif(gifOf(...Array.from({ length: 120 }, () => plainFrame()), [0x3b]), 120).exceeded, false);
	assert.equal(scanGif(Buffer.from("GIF89a"), 120).frames, 0);
	assert.equal(scanGif(Buffer.from("not a gif at all"), 120).exceeded, false);
});

test("a GIF is refused for its frame count before omggif parses it, and exactly the limit is accepted", async () => {
	// The bytes after the last frame are not a valid block, so omggif would throw on them; the refusal for the
	// frame count therefore shows the count was taken first.
	const junk = [0x99];
	await assert.rejects(decodeImage(gifOf(...Array.from({ length: LIMITS.frames + 1 }, () => plainFrame()), junk)), /too many frames/);
	await assert.rejects(decodeImage(gifOf(...Array.from({ length: LIMITS.frames }, () => plainFrame()), junk)), /could not decode the GIF: Unknown gif block/);
	const ok = await decodeImage(gifOf(...Array.from({ length: LIMITS.frames }, () => plainFrame()), [0x3b]));
	assert.equal(ok.frames.length, LIMITS.frames);
	// Frames hidden behind extension blocks and a local palette count as well.
	await assert.rejects(
		decodeImage(gifOf(netscape, ...Array.from({ length: LIMITS.frames + 1 }, () => [...gce, ...comment, ...plainFrame(true)]), junk)),
		/too many frames/,
	);
});

test("a GIF canvas over the pixel limit is refused before omggif parses it", async () => {
	const big = Buffer.from([...gifHeader(3000, 3000), ...plainFrame(), 0x99]);
	await assert.rejects(decodeImage(big), /image is too large/);
});

// ---- WebP ----

function chunk(name: string, payload: number[]): number[] {
	const size = [payload.length & 255, (payload.length >> 8) & 255, (payload.length >> 16) & 255, 0];
	return [...ascii(name), ...size, ...payload, ...(payload.length & 1 ? [0] : [])];
}
function riff(...chunks: number[][]): Buffer {
	const body = [...ascii("WEBP"), ...chunks.flat()];
	return Buffer.from([...ascii("RIFF"), body.length & 255, (body.length >> 8) & 255, (body.length >> 16) & 255, 0, ...body]);
}
const vp8x = (width: number, height: number, anim = true) =>
	chunk("VP8X", [anim ? 2 : 0, 0, 0, 0, (width - 1) & 255, ((width - 1) >> 8) & 255, 0, (height - 1) & 255, ((height - 1) >> 8) & 255, 0]);
const anim = chunk("ANIM", [0, 0, 0, 0, 0, 0]);
/**
 * An ANMF chunk holding only its 16-byte frame header, so node-webpmux parses it but there is nothing to decode.
 * `extra` adds zero bytes; node-webpmux needs none or at least 8 (a sub-chunk header), and an odd payload gets a pad byte.
 */
const anmf = (extra = 0) => chunk("ANMF", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, ...new Array<number>(extra).fill(0)]);
const oddChunk = chunk("EXIF", [1, 2, 3]);

async function libFrames(buf: Buffer): Promise<number> {
	await Image.initLib();
	const image = new Image();
	await image.load(buf);
	return image.frames?.length ?? 0;
}

test("scanWebp counts the ANMF chunks node-webpmux loads, including ones behind odd-sized chunks and padding", async () => {
	const file = riff(vp8x(32, 32), anim, oddChunk, anmf(), anmf(9), oddChunk, anmf(8), chunk("XMP ", [9]));
	assert.equal(await libFrames(file), 3);
	assert.deepEqual(scanWebp(file, 120), { width: 32, height: 32, frames: 3, exceeded: false });
});

test("scanWebp follows a chunk that claims more bytes than the file holds the way node-webpmux does", async () => {
	const cut = riff(vp8x(32, 32), anim, anmf(), anmf(8));
	// Make the last chunk claim 100 bytes of payload while only 24 are there; the library clamps the read.
	const forged = Buffer.from(cut);
	forged.writeUInt32LE(100, cut.length - 28);
	assert.equal(await libFrames(forged), 2);
	assert.equal(scanWebp(forged, 120).frames, 2);
	// Frames after such a chunk are out of reach for the library, and for the scan.
	const after = Buffer.concat([forged, Buffer.from(anmf())]);
	assert.equal(await libFrames(after), 2);
	assert.equal(scanWebp(after, 120).frames, 2);
});

test("scanWebp stops after the limit", () => {
	const many = riff(vp8x(32, 32), anim, ...Array.from({ length: 5000 }, () => anmf()));
	assert.deepEqual(scanWebp(many, 120), { width: 32, height: 32, frames: 121, exceeded: true });
	assert.equal(scanWebp(riff(vp8x(32, 32), anim, ...Array.from({ length: 120 }, () => anmf())), 120).exceeded, false);
});

test("a WebP is refused for its frame count before node-webpmux loads it, and exactly the limit is not", async () => {
	// An ANMF chunk shorter than its 16-byte header makes node-webpmux throw while loading; the refusal for the
	// frame count therefore shows the count was taken first.
	const broken = chunk("ANMF", [1, 2, 3]);
	const good = (n: number) => Array.from({ length: n }, () => anmf());
	await assert.rejects(decodeImage(riff(vp8x(32, 32), anim, oddChunk, ...good(LIMITS.frames), broken)), /too many frames/);
	await assert.rejects(decodeImage(riff(vp8x(32, 32), anim, oddChunk, ...good(LIMITS.frames - 1), broken)), /could not decode the WEBP/);
	// Exactly the limit loads; the frames hold no image data, which is reported after the limits pass.
	await assert.rejects(decodeImage(riff(vp8x(32, 32), anim, ...Array.from({ length: LIMITS.frames }, () => anmf()))), /frame 1 holds no image data/);
});

test("a WebP canvas over the pixel limit is refused before node-webpmux loads it", async () => {
	const broken = chunk("ANMF", [1, 2, 3]);
	await assert.rejects(decodeImage(riff(vp8x(3000, 3000), anim, anmf(), broken)), /image is too large/);
});

test("trailing ANMF chunks after a still image are ignored by the library and do not count against the limit", async () => {
	await Image.initLib();
	const img = await Image.getEmptyImage();
	await img.setImageData(Buffer.alloc(8 * 8 * 4, 0xff), { width: 8, height: 8, lossless: 9, exact: true });
	const still = await img.save(null);
	assert.ok(still);
	const withTail = Buffer.concat([still, ...Array.from({ length: LIMITS.frames * 3 }, () => Buffer.from(anmf()))]);
	assert.equal(scanWebp(withTail, LIMITS.frames).exceeded, false);
	assert.equal((await decodeImage(withTail)).frames.length, 1);
	const fixture = readFileSync(new URL("./fixtures/anim.webp", import.meta.url));
	assert.equal(scanWebp(fixture, 120).frames, await libFrames(fixture));
});
