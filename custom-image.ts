import { readFile, stat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import omggif from "omggif";
import webpmux from "node-webpmux";
import UPNG from "upng-js";
import { type Sprite, limitSize } from "./sprite.ts";

// The decoders are CommonJS packages, so Node only offers their default export.
const { GifReader } = omggif;
const { Image: WebPImage } = webpmux;

/** What a custom character image may cost. Decoding runs on pi's main thread, so the limits are tight. */
export const LIMITS = {
	fileBytes: 20 * 1024 * 1024,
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

export type Format = "gif" | "png" | "webp";

export function detectFormat(buf: Uint8Array): Format | undefined {
	const ascii = (from: number, to: number) => String.fromCharCode(...buf.subarray(from, to));
	if (buf.length >= 6 && ascii(0, 4) === "GIF8") return "gif";
	if (buf.length >= 8 && buf[0] === 0x89 && ascii(1, 4) === "PNG") return "png";
	if (buf.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
	return undefined;
}

/**
 * Reads width, height and frame count from the PNG chunk headers, before any pixel is inflated. The frame count is
 * the larger of the declared one (acTL) and the number of frame control chunks (fcTL) actually present, because the
 * decoder inflates every fcTL frame whatever acTL says.
 */
export function probePng(buf: Uint8Array): { width: number; height: number; frames: number } {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	let width = 0;
	let height = 0;
	let declared = 1;
	let controlChunks = 0;
	for (let pos = 8; pos + 8 <= buf.length; ) {
		const length = view.getUint32(pos);
		const type = String.fromCharCode(...buf.subarray(pos + 4, pos + 8));
		if (type === "IHDR" && pos + 16 <= buf.length) {
			width = view.getUint32(pos + 8);
			height = view.getUint32(pos + 12);
		} else if (type === "acTL" && pos + 12 <= buf.length) {
			declared = view.getUint32(pos + 8);
		} else if (type === "fcTL") {
			controlChunks++;
		} else if (type === "IEND") {
			break;
		}
		pos += 12 + length;
	}
	return { width, height, frames: Math.max(declared, controlChunks) };
}

function toSprite(rgba: Uint8Array, width: number, height: number): Sprite {
	return limitSize({ width, height, rgba }, KEEP_SIDE);
}

async function decodeGif(buf: Uint8Array): Promise<DecodedImage> {
	const reader = new GifReader(buf);
	const { width, height } = reader;
	checkSize(width, height, reader.numFrames());
	const canvas = new Uint8Array(width * height * 4);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	let saved: Uint8Array | undefined;
	for (let i = 0; i < reader.numFrames(); i++) {
		if (i > 0) await yieldToEventLoop();
		const info = reader.frameInfo(i);
		delays.push(normalizeDelay(info.delay * 10));
		// Disposal 3 restores the canvas as it was before this frame was drawn.
		if (info.disposal === 3) saved = canvas.slice();
		const patch = new Uint8Array(width * height * 4);
		reader.decodeAndBlitFrameRGBA(i, patch);
		for (let y = info.y; y < info.y + info.height; y++) {
			for (let x = info.x; x < info.x + info.width; x++) {
				const p = (y * width + x) * 4;
				if (patch[p + 3]) {
					canvas.set(patch.subarray(p, p + 3), p);
					canvas[p + 3] = 255;
				}
			}
		}
		frames.push(toSprite(canvas.slice(), width, height));
		if (info.disposal === 2) {
			for (let y = info.y; y < info.y + info.height; y++) canvas.fill(0, (y * width + info.x) * 4, (y * width + info.x + info.width) * 4);
		} else if (info.disposal === 3 && saved) {
			canvas.set(saved);
		}
	}
	return { frames, delays };
}

async function decodePng(buf: Uint8Array): Promise<DecodedImage> {
	const { width, height, frames: count } = probePng(buf);
	checkSize(width, height, Math.max(1, count));
	await yieldToEventLoop();
	const img = UPNG.decode(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
	// The headers were checked first; check what the decoder really produced as well.
	checkSize(img.width, img.height, Math.max(1, img.frames.length));
	await yieldToEventLoop();
	const rgbaFrames = UPNG.toRGBA8(img);
	const frames: Sprite[] = [];
	for (let i = 0; i < rgbaFrames.length; i++) {
		if (i > 0) await yieldToEventLoop();
		frames.push(toSprite(new Uint8Array(rgbaFrames[i]!), img.width, img.height));
	}
	return { frames, delays: rgbaFrames.map((_, i) => normalizeDelay(img.frames[i]?.delay)) };
}

let webpReady = false;

async function decodeWebp(buf: Buffer): Promise<DecodedImage> {
	if (!webpReady) {
		await WebPImage.initLib();
		webpReady = true;
	}
	const image = new WebPImage();
	await image.load(buf);
	const { width, height } = image;
	checkSize(width, height, image.hasAnim ? image.frames.length : 1);
	if (!image.hasAnim) {
		return { frames: [toSprite(new Uint8Array(await image.getImageData()), width, height)], delays: [DEFAULT_DELAY_MS] };
	}
	const canvas = new Uint8Array(width * height * 4);
	const frames: Sprite[] = [];
	const delays: number[] = [];
	for (let i = 0; i < image.frames.length; i++) {
		const f = image.frames[i]!;
		// The ANMF offsets are stored halved: the real pixel offset is twice the value node-webpmux reports.
		const left = f.x * 2;
		const top = f.y * 2;
		if (f.width < 1 || f.height < 1 || left + f.width > width || top + f.height > height) {
			throw new CharacterImageError(`frame ${i + 1} lies outside the ${width}x${height} canvas`);
		}
		await yieldToEventLoop();
		const data = await image.getFrameData(i);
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
		frames.push(toSprite(canvas.slice(), width, height));
		if (f.dispose) {
			for (let y = 0; y < f.height; y++) canvas.fill(0, ((top + y) * width + left) * 4, ((top + y) * width + left + f.width) * 4);
		}
	}
	return { frames, delays };
}

/** Decodes a GIF, APNG, animated WebP or still PNG/WebP. Throws `CharacterImageError` with a readable reason. */
export async function decodeImage(buf: Buffer): Promise<DecodedImage> {
	const format = detectFormat(buf);
	if (!format) throw new CharacterImageError("not a GIF, PNG or WebP image");
	try {
		if (format === "gif") return await decodeGif(buf);
		if (format === "png") return await decodePng(buf);
		return await decodeWebp(buf);
	} catch (error) {
		if (error instanceof CharacterImageError) throw error;
		throw new CharacterImageError(`could not decode the ${format.toUpperCase()}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export async function loadImageFile(path: string): Promise<DecodedImage> {
	let size: number;
	try {
		const info = await stat(path);
		if (!info.isFile()) throw new CharacterImageError("not a file");
		size = info.size;
	} catch (error) {
		if (error instanceof CharacterImageError) throw error;
		throw new CharacterImageError(`cannot read the file: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (size > LIMITS.fileBytes) throw new CharacterImageError(`file is too large (${size} bytes, at most ${LIMITS.fileBytes})`);
	let buf: Buffer;
	try {
		buf = await readFile(path);
	} catch (error) {
		throw new CharacterImageError(`cannot read the file: ${error instanceof Error ? error.message : String(error)}`);
	}
	return decodeImage(buf);
}
