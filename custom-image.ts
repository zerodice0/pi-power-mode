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
const GIF_INTERLACE = [[0, 8], [4, 8], [2, 4], [1, 2]] as const;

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

function replaceRect(canvas: Uint8Array, start: number, stride: number, patch: Uint8Array, rowBytes: number): void {
	if (rowBytes === stride) {
		canvas.set(patch, start);
		return;
	}
	for (let s = 0, p = start; s < patch.length; s += rowBytes, p += stride) {
		canvas.set(patch.subarray(s, s + rowBytes), p);
	}
}

function clearRect(canvas: Uint8Array, start: number, stride: number, rowBytes: number, height: number): void {
	if (rowBytes === stride) {
		canvas.fill(0, start, start + stride * height);
		return;
	}
	for (let y = 0, p = start; y < height; y++, p += stride) canvas.fill(0, p, p + rowBytes);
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
	const stride = width * 4;
	const canvas = new Uint8Array(stride * height);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	let saved: Uint8Array | undefined;
	let scratch: { patch: Uint8Array; patchPixels: Uint32Array; canvasPixels: Uint32Array } | undefined;
	for (let i = 0; i < reader.numFrames(); i++) {
		if (i > 0) await yieldToEventLoop();
		signal?.throwIfAborted();
		const frame = reader.frameInfo(i);
		const info = frame as typeof frame & { interlaced: boolean };
		delays.push(normalizeDelay(info.delay * 10));
		// Disposal 3 restores the canvas as it was before this frame was drawn.
		if (info.disposal === 3) {
			if (!saved) saved = new Uint8Array(canvas.length);
			saved.set(canvas);
		}
		const start = info.y * stride + info.x * 4;
		const rowBytes = info.width * 4;
		if (info.interlaced) {
			// omggif jumps into empty interlace passes on short frames. Decode in file order, then place the rows.
			if (!scratch) {
				const patch = new Uint8Array(canvas.length);
				scratch = { patch, patchPixels: new Uint32Array(patch.buffer), canvasPixels: new Uint32Array(canvas.buffer) };
			} else {
				clearRect(scratch.patch, start, stride, rowBytes, info.height);
			}
			const { patch, patchPixels, canvasPixels } = scratch;
			info.interlaced = false;
			reader.decodeAndBlitFrameRGBA(i, patch);
			info.interlaced = true;
			let src = start / 4;
			for (const [first, step] of GIF_INTERLACE) {
				for (let y = first; y < info.height; y += step, src += width) {
					const dest = start / 4 + y * width;
					for (let x = 0; x < info.width; x++) {
						const pixel = patchPixels[src + x]!;
						if (pixel !== 0) canvasPixels[dest + x] = pixel;
					}
				}
			}
		} else {
			reader.decodeAndBlitFrameRGBA(i, canvas);
		}
		frames.push(snapshotSprite(canvas, width, height));
		if (info.disposal === 2) {
			clearRect(canvas, start, stride, rowBytes, info.height);
		} else if (info.disposal === 3) {
			canvas.set(saved!);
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
	const stride = img.width * 4;
	if (img.frames.length === 0) {
		const rgba = UPNG.toRGBA8.decodeImage(img.data, img.width, img.height, img);
		return { frames: [toSprite(rgba, img.width, img.height)], delays: [DEFAULT_DELAY_MS] };
	}
	const canvas = new Uint8Array(stride * img.height);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	const alreadyRgba = img.ctype === 6 && img.depth === 8;
	let saved: Uint8Array | undefined;
	for (let i = 0; i < img.frames.length; i++) {
		if (i > 0) await yieldToEventLoop();
		signal?.throwIfAborted();
		const frame = img.frames[i]!;
		const { x, y, width, height } = frame.rect;
		const start = y * stride + x * 4;
		const rowBytes = width * 4;
		const patch = alreadyRgba ? frame.data : UPNG.toRGBA8.decodeImage(frame.data, width, height, img);
		if (frame.dispose === 2) {
			if (!saved) saved = new Uint8Array(canvas.length);
			saved.set(canvas);
		}
		// readPng pads the first frame to canvas size. Treat it as a replacement, as UPNG did.
		if (i === 0 || frame.blend === 0) {
			replaceRect(canvas, start, stride, patch, rowBytes);
		} else {
			// Keep UPNG's rounding for APNG OVER; only the fully opaque case is an exact replacement.
			for (let row = 0, s = 0, dest = start; row < height; row++, dest += stride) {
				for (let p = dest; p < dest + rowBytes; p += 4, s += 4) {
					const alpha = patch[s + 3]!;
					if (alpha === 255) {
						canvas[p] = patch[s]!;
						canvas[p + 1] = patch[s + 1]!;
						canvas[p + 2] = patch[s + 2]!;
						canvas[p + 3] = 255;
					} else {
						const front = alpha * (1 / 255);
						const back = canvas[p + 3]! * (1 / 255);
						const remain = 1 - front;
						const out = front + back * remain;
						const inv = out === 0 ? 0 : 1 / out;
						for (let c = 0; c < 3; c++) canvas[p + c] = (patch[s + c]! * front + canvas[p + c]! * back * remain) * inv;
						canvas[p + 3] = 255 * out;
					}
				}
			}
		}
		frames.push(snapshotSprite(canvas, img.width, img.height));
		delays.push(normalizeDelay(frame.delay));
		// PREVIOUS restores the canvas before this frame, after the previous frame's own disposal.
		if (frame.dispose === 1) clearRect(canvas, start, stride, rowBytes, height);
		else if (frame.dispose === 2) canvas.set(saved!);
	}
	return { frames, delays };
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
	const stride = width * 4;
	const canvas = new Uint8Array(stride * height);
	const pixels = new DataView(canvas.buffer);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	for (let i = 0; i < image.frames.length; i++) {
		const f = image.frames[i]!;
		const start = f.y * 2 * stride + f.x * 8;
		const rowBytes = f.width * 4;
		await yieldToEventLoop();
		signal?.throwIfAborted();
		const data = await image.getFrameData(i);
		signal?.throwIfAborted();
		delays.push(normalizeDelay(f.delay));
		if (f.blend === false) {
			replaceRect(canvas, start, stride, data, rowBytes);
		} else {
			const patch = new DataView(data.buffer, data.byteOffset, data.byteLength);
			for (let y = 0, s = 0, dest = start; y < f.height; y++, dest += stride) {
				for (let p = dest; p < dest + rowBytes; p += 4, s += 4) {
					const pixel = patch.getUint32(s, true);
					const alpha = pixel >>> 24;
					if (alpha === 0) continue;
					if (alpha === 255 || canvas[p + 3] === 0) {
						pixels.setUint32(p, pixel, true);
					} else {
						const back = canvas[p + 3]!;
						// Source-over weights in units of 1/255². Round straight RGB and alpha independently.
						const frontWeight = alpha * 255;
						const backWeight = back * (255 - alpha);
						const out = frontWeight + backWeight;
						for (let c = 0; c < 3; c++) canvas[p + c] = Math.round((data[s + c]! * frontWeight + canvas[p + c]! * backWeight) / out);
						canvas[p + 3] = Math.round(out / 255);
					}
				}
			}
		}
		frames.push(snapshotSprite(canvas, width, height));
		if (f.dispose) clearRect(canvas, start, stride, rowBytes, f.height);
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
