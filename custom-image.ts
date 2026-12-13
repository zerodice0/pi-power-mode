import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import omggif from "omggif";
import webpmux from "node-webpmux";
import UPNG from "upng-js";
import { BoundedFileError, MAX_FILE_BYTES, readBoundedFile } from "./bounded-file.ts";
import { type ContainerScan, scanGif, scanWebp } from "./frame-scan.ts";
import { probePng, readPng } from "./png-guard.ts";
import { type Sprite, limitSize, limitSizeCopy } from "./sprite.ts";

// The decoders are CommonJS packages, so Node only offers their default export.
const { GifReader } = omggif;
const { Image: WebPImage } = webpmux;

/** What a custom character image may cost. Decoding runs on pi's main thread, so the limits are tight. */
export const LIMITS = {
	fileBytes: MAX_FILE_BYTES,
	frames: 120,
	/** Width times height of one frame. */
	framePixels: 4 * 1024 * 1024,
	/** Width times height times frame count. */
	totalPixels: 16_000_000,
};
/** Frames are kept at most this many pixels per side; the renderer shrinks them further. */
const KEEP_SIDE = 160;
/** Browsers treat very short GIF delays as 100 ms, and so does this. */
const SHORT_DELAY_MS = 10;
const DEFAULT_DELAY_MS = 100;
const MIN_DELAY_MS = 40;

export class CharacterImageError extends Error {}

export type DecodedImage = { frames: Sprite[]; delays: number[] };

/** Delays of 10 ms or less become 100 ms; nothing is faster than 40 ms. */
export function normalizeDelay(ms: number | undefined): number {
	if (ms === undefined || !Number.isFinite(ms) || ms <= SHORT_DELAY_MS) return DEFAULT_DELAY_MS;
	return Math.max(MIN_DELAY_MS, Math.round(ms));
}

function checkSize(width: number, height: number, frames: number): void {
	if (!(width > 0 && height > 0 && frames > 0)) throw new CharacterImageError("the image is empty");
	if (frames > LIMITS.frames) throw new CharacterImageError(`too many frames (${frames}, at most ${LIMITS.frames})`);
	if (width * height > LIMITS.framePixels) {
		throw new CharacterImageError(`image is too large (${width}x${height}, at most ${LIMITS.framePixels} pixels per frame)`);
	}
	if (width * height * frames > LIMITS.totalPixels) {
		throw new CharacterImageError(`animation is too large (${width}x${height} x ${frames} frames)`);
	}
}

/**
 * Applies the frame and size limits to a container walk made before the decoder library ran. The libraries
 * create an object per frame while they parse, so the count has to be checked first.
 */
function checkScan(scan: ContainerScan): void {
	if (scan.exceeded) throw new CharacterImageError(`too many frames (at most ${LIMITS.frames})`);
	if (scan.width && scan.height) checkSize(scan.width, scan.height, Math.max(1, scan.frames));
}

export type Format = "gif" | "png" | "webp";

export function detectFormat(buf: Uint8Array): Format | undefined {
	const ascii = (from: number, to: number) => String.fromCharCode(...buf.subarray(from, to));
	if (buf.length >= 6 && ascii(0, 4) === "GIF8") return "gif";
	if (buf.length >= 8 && buf[0] === 0x89 && ascii(1, 4) === "PNG") return "png";
	if (buf.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
	return undefined;
}

export { probePng };

function toSprite(rgba: Uint8Array, width: number, height: number): Sprite {
	return limitSize({ width, height, rgba }, KEEP_SIDE);
}

/** A frame of the canvas that keeps being drawn on: the sprite gets its own pixels, copied only when not shrunk. */
function snapshotSprite(canvas: Uint8Array, width: number, height: number): Sprite {
	return limitSizeCopy({ width, height, rgba: canvas }, KEEP_SIDE);
}

async function decodeGif(buf: Uint8Array, signal?: AbortSignal): Promise<DecodedImage> {
	// GifReader parses every block, and builds an object for each frame, in its constructor.
	checkScan(scanGif(buf, LIMITS.frames));
	const reader = new GifReader(buf);
	const { width, height } = reader;
	checkSize(width, height, reader.numFrames());
	// A frame is decoded into an index stream of its own width times height, so every frame must lie inside the
	// canvas before the first one is decoded.
	for (let i = 0; i < reader.numFrames(); i++) {
		const f = reader.frameInfo(i);
		if (f.width < 1 || f.height < 1 || f.x < 0 || f.y < 0 || f.x + f.width > width || f.y + f.height > height) {
			throw new CharacterImageError(`frame ${i + 1} lies outside the ${width}x${height} canvas`);
		}
	}
	const canvas = new Uint8Array(width * height * 4);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	let saved: Uint8Array | undefined;
	// One scratch buffer for every frame. The decoder writes opaque pixels only, so it is cleared before each frame.
	const patch = new Uint8Array(width * height * 4);
	for (let i = 0; i < reader.numFrames(); i++) {
		if (i > 0) await yieldToEventLoop();
		signal?.throwIfAborted();
		const info = reader.frameInfo(i);
		delays.push(normalizeDelay(info.delay * 10));
		// Disposal 3 restores the canvas as it was before this frame was drawn.
		if (info.disposal === 3) {
			if (!saved) saved = new Uint8Array(canvas.length);
			saved.set(canvas);
		}
		if (i > 0) patch.fill(0);
		reader.decodeAndBlitFrameRGBA(i, patch);
		// Only the frame's own rectangle is read. A small interlaced frame can make the decoder write rows beyond
		// it, and those pixels must not reach the canvas.
		const rowBytes = info.width * 4;
		for (let y = info.y; y < info.y + info.height; y++) {
			const start = (y * width + info.x) * 4;
			const end = start + rowBytes;
			for (let p = start; p < end; p += 4) {
				if (patch[p + 3]) {
					canvas[p] = patch[p]!;
					canvas[p + 1] = patch[p + 1]!;
					canvas[p + 2] = patch[p + 2]!;
					canvas[p + 3] = 255;
				}
			}
		}
		frames.push(snapshotSprite(canvas, width, height));
		if (info.disposal === 2) {
			for (let y = info.y; y < info.y + info.height; y++) canvas.fill(0, (y * width + info.x) * 4, (y * width + info.x + info.width) * 4);
		} else if (info.disposal === 3 && saved) {
			canvas.set(saved);
		}
	}
	return { frames, delays };
}

async function decodePng(buf: Uint8Array, signal?: AbortSignal): Promise<DecodedImage> {
	const { width, height, frames: count } = probePng(buf);
	checkSize(width, height, Math.max(1, count));
	// readPng checks the sizes before it inflates and hands UPNG.toRGBA8 rows that are already unfiltered.
	const img = await readPng(buf, checkSize, LIMITS.frames, signal);
	// The headers were checked first; check what the decoder really produced as well.
	checkSize(img.width, img.height, Math.max(1, img.frames.length));
	await yieldToEventLoop();
	signal?.throwIfAborted();
	const rgbaFrames = UPNG.toRGBA8(img);
	const frames: Sprite[] = [];
	for (let i = 0; i < rgbaFrames.length; i++) {
		if (i > 0) await yieldToEventLoop();
		signal?.throwIfAborted();
		frames.push(toSprite(new Uint8Array(rgbaFrames[i]!), img.width, img.height));
	}
	return { frames, delays: rgbaFrames.map((_, i) => normalizeDelay(img.frames[i]?.delay)) };
}

let webpReady = false;

async function decodeWebp(buf: Buffer, signal?: AbortSignal): Promise<DecodedImage> {
	// Image.load builds an object for every ANMF chunk before it returns.
	checkScan(scanWebp(buf, LIMITS.frames));
	if (!webpReady) {
		await WebPImage.initLib();
		webpReady = true;
	}
	signal?.throwIfAborted();
	const image = new WebPImage();
	await image.load(buf);
	signal?.throwIfAborted();
	const { width, height } = image;
	checkSize(width, height, image.hasAnim ? image.frames.length : 1);
	if (!image.hasAnim) {
		// libwebp decodes the size stored in the compressed data, and node-webpmux copies width * height * 4 bytes
		// from the container's size; the two must agree before anything is decoded.
		const coded = image.data.vp8 ?? image.data.vp8l;
		if (!coded) throw new CharacterImageError("the WebP holds no image data");
		checkSize(coded.width, coded.height, 1);
		if (coded.width !== width || coded.height !== height) {
			throw new CharacterImageError(`the WebP header says ${width}x${height} but the image data is ${coded.width}x${coded.height}`);
		}
		const pixels = await image.getImageData();
		signal?.throwIfAborted();
		return { frames: [toSprite(new Uint8Array(pixels), width, height)], delays: [DEFAULT_DELAY_MS] };
	}
	// Check every frame before decoding the first one.
	for (let i = 0; i < image.frames.length; i++) {
		const f = image.frames[i]!;
		// The ANMF offsets are stored halved: the real pixel offset is twice the value node-webpmux reports.
		if (f.width < 1 || f.height < 1 || f.x * 2 + f.width > width || f.y * 2 + f.height > height) {
			throw new CharacterImageError(`frame ${i + 1} lies outside the ${width}x${height} canvas`);
		}
		// The ANMF size, not the compressed data's, sizes the buffer node-webpmux reads back from libwebp.
		const coded = f.vp8 ?? f.vp8l;
		if (!coded) throw new CharacterImageError(`frame ${i + 1} holds no image data`);
		if (coded.width !== f.width || coded.height !== f.height) {
			throw new CharacterImageError(`frame ${i + 1} header says ${f.width}x${f.height} but its image data is ${coded.width}x${coded.height}`);
		}
	}
	const canvas = new Uint8Array(width * height * 4);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	for (let i = 0; i < image.frames.length; i++) {
		const f = image.frames[i]!;
		const left = f.x * 2;
		const top = f.y * 2;
		await yieldToEventLoop();
		signal?.throwIfAborted();
		const data = await image.getFrameData(i);
		signal?.throwIfAborted();
		delays.push(normalizeDelay(f.delay));
		for (let y = 0; y < f.height; y++) {
			for (let x = 0; x < f.width; x++) {
				const s = (y * f.width + x) * 4;
				const p = ((top + y) * width + left + x) * 4;
				const alpha = data[s + 3]!;
				if (f.blend === false || alpha === 255) {
					canvas[p] = data[s]!;
					canvas[p + 1] = data[s + 1]!;
					canvas[p + 2] = data[s + 2]!;
					canvas[p + 3] = alpha;
				} else if (alpha > 0) {
					// Alpha blending over what the canvas already holds.
					const back = canvas[p + 3]! / 255;
					const front = alpha / 255;
					const out = front + back * (1 - front);
					for (let c = 0; c < 3; c++) canvas[p + c] = (data[s + c]! * front + canvas[p + c]! * back * (1 - front)) / out;
					canvas[p + 3] = out * 255;
				}
			}
		}
		frames.push(snapshotSprite(canvas, width, height));
		if (f.dispose) {
			for (let y = 0; y < f.height; y++) canvas.fill(0, ((top + y) * width + left) * 4, ((top + y) * width + left + f.width) * 4);
		}
	}
	return { frames, delays };
}

/**
 * Decodes a GIF, APNG, animated WebP or still PNG/WebP. Throws `CharacterImageError` with a readable reason. When
 * `signal` is aborted the decode stops at its next frame or chunk boundary and rejects with the signal's reason.
 */
export async function decodeImage(buf: Buffer, signal?: AbortSignal): Promise<DecodedImage> {
	signal?.throwIfAborted();
	const format = detectFormat(buf);
	if (!format) throw new CharacterImageError("not a GIF, PNG or WebP image");
	try {
		if (format === "gif") return await decodeGif(buf, signal);
		if (format === "png") return await decodePng(buf, signal);
		return await decodeWebp(buf, signal);
	} catch (error) {
		if (error instanceof CharacterImageError || signal?.aborted) throw error;
		throw new CharacterImageError(`could not decode the ${format.toUpperCase()}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Reads and decodes an image file. Aborting `signal` stops the read or the decode and rejects with its reason. */
export async function loadImageFile(path: string, signal?: AbortSignal): Promise<DecodedImage> {
	let buf: Buffer;
	try {
		buf = await readBoundedFile(path, LIMITS.fileBytes, signal);
	} catch (error) {
		if (error instanceof BoundedFileError) throw new CharacterImageError(error.message);
		throw error;
	}
	return decodeImage(buf, signal);
}
