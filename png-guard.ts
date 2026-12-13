import { createInflate } from "node:zlib";
import UPNG from "upng-js";

// Reads a PNG or APNG into the shape `UPNG.decode` returns, so that `UPNG.toRGBA8` can convert it, without letting
// upng-js parse the file. upng-js trusts the file: it inflates without a size limit, sizes arrays from chunk lengths,
// loops forever on a text chunk without a terminator, reads frame rectangles that lie outside the canvas and
// de-interlaces 1-bit and sub-rectangle images wrongly. So the chunks are parsed here, every size is checked against
// the headers before any inflate, and each zlib stream is inflated exactly once, into a buffer of exactly the size
// the headers allow, where the scanline filters are removed in place.

export class PngError extends Error {}

/** Called with the canvas size and the frame count once the headers are known, before any data is inflated. */
export type PngCheck = (width: number, height: number, frames: number) => void;

export type PngFrame = {
	rect: { x: number; y: number; width: number; height: number };
	/** Milliseconds, as `UPNG.decode` reports them. */
	delay: number;
	dispose: number;
	blend: number;
	/** Rows of the frame without filter bytes. */
	data: Uint8Array;
};

/** What `UPNG.toRGBA8` reads. */
export type PngImage = {
	width: number;
	height: number;
	depth: number;
	ctype: number;
	tabs: { PLTE?: Uint8Array; tRNS?: Uint8Array | number | number[]; acTL?: { num_frames: number; num_plays: number } };
	frames: PngFrame[];
	data: Uint8Array;
};

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
/** Adam7: first row, first column, row step and column step of each of the seven passes. */
const PASSES = [
	[0, 0, 8, 8],
	[0, 4, 8, 8],
	[4, 0, 8, 4],
	[0, 2, 4, 4],
	[2, 0, 4, 2],
	[0, 1, 2, 2],
	[1, 0, 2, 1],
] as const;

type Chunk = { type: string; data: Uint8Array };

/** Walks the chunks that lie completely inside the file, up to and including IEND. CRCs are not checked. */
function* walk(buf: Uint8Array): Generator<Chunk> {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	for (let pos = 8; pos + 12 <= buf.length; ) {
		const length = view.getUint32(pos);
		if (pos + 12 + length > buf.length) return;
		const type = String.fromCharCode(buf[pos + 4]!, buf[pos + 5]!, buf[pos + 6]!, buf[pos + 7]!);
		yield { type, data: buf.subarray(pos + 8, pos + 8 + length) };
		if (type === "IEND") return;
		pos += 12 + length;
	}
}

/**
 * Reads width, height and frame count from the PNG chunk headers, before any pixel is inflated. The frame count is
 * the larger of the declared one (acTL) and the number of frame control chunks (fcTL) actually present.
 */
export function probePng(buf: Uint8Array): { width: number; height: number; frames: number } {
	let width = 0;
	let height = 0;
	let seenHeader = false;
	let declared = 1;
	let controlChunks = 0;
	for (const { type, data } of walk(buf)) {
		const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		if (type === "IHDR" && !seenHeader && data.length >= 8) {
			seenHeader = true;
			width = view.getUint32(0);
			height = view.getUint32(4);
		} else if (type === "acTL" && data.length >= 4) {
			declared = view.getUint32(0);
		} else if (type === "fcTL") {
			controlChunks++;
		}
	}
	return { width, height, frames: Math.max(declared, controlChunks) };
}

type Header = { width: number; height: number; depth: number; ctype: number; interlace: number; bits: number };

function parseHeader(data: Uint8Array): Header {
	if (data.length !== 13) throw new PngError("the header chunk has the wrong size");
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const width = view.getUint32(0);
	const height = view.getUint32(4);
	const [depth, ctype, compression, filter, interlace] = [data[8]!, data[9]!, data[10]!, data[11]!, data[12]!];
	if (!DEPTHS[ctype]?.includes(depth)) throw new PngError(`unsupported color type ${ctype} with bit depth ${depth}`);
	if (compression !== 0 || filter !== 0) throw new PngError("unsupported compression or filter method");
	if (interlace > 1) throw new PngError("unsupported interlace method");
	if (!(width > 0 && height > 0 && width <= 0x7fffffff && height <= 0x7fffffff)) throw new PngError("the image is empty");
	return { width, height, depth, ctype, interlace, bits: CHANNELS[ctype]! * depth };
}

/** Pixel columns and rows that pass `index` of Adam7 covers in a `width` x `height` image. */
function passSize(index: number, width: number, height: number): [number, number] {
	const [row, col, rowStep, colStep] = PASSES[index]!;
	return [Math.max(0, Math.ceil((width - col) / colStep)), Math.max(0, Math.ceil((height - row) / rowStep))];
}

const rowBytes = (width: number, bits: number) => Math.ceil((width * bits) / 8);

/** Size of the inflated image data (filter bytes included) of a `width` x `height` image. */
function rawSize(width: number, height: number, bits: number, interlace: number): number {
	if (!interlace) return height * (1 + rowBytes(width, bits));
	let total = 0;
	for (let pass = 0; pass < 7; pass++) {
		const [sw, sh] = passSize(pass, width, height);
		if (sw > 0 && sh > 0) total += sh * (1 + rowBytes(sw, bits));
	}
	return total;
}

/**
 * Reverses the scanline filters of `rows` rows that start at `offset` (each behind a filter byte) and packs the
 * result at the same offset, rows back to back without filter bytes. A row is written below the place its input
 * starts, so the data can be rewritten in place: byte `x` of a row is stored before any input byte after `x` is read.
 * Each filter type has its own loop, with the first `pixelBytes` bytes (no left neighbor) and the first row (no row
 * above) handled apart, so the loops hold no per-byte branches. Typed array stores wrap to 8 bits by themselves.
 */
function unfilter(data: Uint8Array, offset: number, bpl: number, rows: number, pixelBytes: number): void {
	const lead = Math.min(pixelBytes, bpl);
	for (let y = 0; y < rows; y++) {
		const src = offset + y * (bpl + 1) + 1;
		const filter = data[src - 1]!;
		if (filter > 4) throw new PngError(`unknown filter type ${filter}`);
		const dst = offset + y * bpl;
		const up = y > 0 ? dst - bpl : -1;
		const end = dst + bpl;
		if (filter === 0 || (filter === 2 && up < 0)) {
			data.copyWithin(dst, src, src + bpl);
		} else if (filter === 1 || (filter === 4 && up < 0)) {
			// Paeth without a row above always picks the left neighbor, which is what Sub adds.
			for (let i = 0; i < lead; i++) data[dst + i] = data[src + i]!;
			for (let i = dst + lead, j = src + lead; i < end; i++, j++) data[i] = data[j]! + data[i - pixelBytes]!;
		} else if (filter === 2) {
			for (let i = dst, j = src, k = up; i < end; i++, j++, k++) data[i] = data[j]! + data[k]!;
		} else if (filter === 3) {
			if (up < 0) {
				for (let i = 0; i < lead; i++) data[dst + i] = data[src + i]!;
				for (let i = dst + lead, j = src + lead; i < end; i++, j++) data[i] = data[j]! + (data[i - pixelBytes]! >> 1);
			} else {
				for (let i = 0; i < lead; i++) data[dst + i] = data[src + i]! + (data[up + i]! >> 1);
				for (let i = dst + lead, j = src + lead, k = up + lead; i < end; i++, j++, k++) {
					data[i] = data[j]! + ((data[i - pixelBytes]! + data[k]!) >> 1);
				}
			}
		} else {
			// Paeth with a row above.
			if (pixelBytes === 4) {
				paeth4(data, dst, src, up, end);
			} else {
				for (let i = 0; i < lead; i++) data[dst + i] = data[src + i]! + data[up + i]!;
				paethRow(data, dst + lead, src + lead, up + lead, end, pixelBytes);
			}
		}
	}
}

/** Paeth-unfilters the bytes `i` to `end` of a row (input from `j`, row above from `k`) whose left neighbor is `pixelBytes` back. */
function paethRow(data: Uint8Array, i: number, j: number, k: number, end: number, pixelBytes: number): void {
	for (; i < end; i++, j++, k++) data[i] = data[j]! + paeth(data[i - pixelBytes]!, data[k]!, data[k - pixelBytes]!);
}

/**
 * The Paeth predictor of left `a`, above `b` and above-left `c`, without branches: on noisy images the comparison
 * outcomes are unpredictable and a mispredicted branch per byte costs more than the arithmetic. A mask is all ones
 * (-1) where the difference it is made from is not negative.
 */
function paeth(a: number, b: number, c: number): number {
	const da = b - c;
	const db = a - c;
	const dc = da + db;
	const pa = (da ^ (da >> 31)) - (da >> 31);
	const pb = (db ^ (db >> 31)) - (db >> 31);
	const pc = (dc ^ (dc >> 31)) - (dc >> 31);
	const useA = ~((pb - pa) >> 31) & ~((pc - pa) >> 31);
	const useB = ~((pc - pb) >> 31);
	return (a & useA) | (~useA & ((b & useB) | (c & ~useB)));
}

/**
 * Paeth-unfilters a row of four-byte pixels (`end - dst` is a multiple of 4) that has a row above. The left and
 * above-left neighbors are kept in local variables, so a pixel does not wait for the stores of the one before it.
 * The first pixel has no left neighbors, which the zeros the variables start with stand for.
 */
function paeth4(data: Uint8Array, dst: number, src: number, up: number, end: number): void {
	let a0 = 0;
	let a1 = 0;
	let a2 = 0;
	let a3 = 0;
	let c0 = 0;
	let c1 = 0;
	let c2 = 0;
	let c3 = 0;
	for (let i = dst, j = src, k = up; i < end; i += 4, j += 4, k += 4) {
		const b0 = data[k]!;
		const b1 = data[k + 1]!;
		const b2 = data[k + 2]!;
		const b3 = data[k + 3]!;
		a0 = (data[j]! + paeth(a0, b0, c0)) & 255;
		a1 = (data[j + 1]! + paeth(a1, b1, c1)) & 255;
		a2 = (data[j + 2]! + paeth(a2, b2, c2)) & 255;
		a3 = (data[j + 3]! + paeth(a3, b3, c3)) & 255;
		data[i] = a0;
		data[i + 1] = a1;
		data[i + 2] = a2;
		data[i + 3] = a3;
		c0 = b0;
		c1 = b1;
		c2 = b2;
		c3 = b3;
	}
}

/** Turns inflated image data into rows without filter bytes or interlacing. Rewrites `raw` unless it is interlaced. */
function plainRows(raw: Uint8Array, width: number, height: number, bits: number, interlace: number): Uint8Array {
	const pixelBytes = Math.max(1, bits >> 3);
	const bpl = rowBytes(width, bits);
	if (!interlace) {
		unfilter(raw, 0, bpl, height, pixelBytes);
		return raw.subarray(0, height * bpl);
	}
	const out = new Uint8Array(height * bpl);
	let offset = 0;
	for (let pass = 0; pass < 7; pass++) {
		const [sw, sh] = passSize(pass, width, height);
		if (sw === 0 || sh === 0) continue;
		const passBpl = rowBytes(sw, bits);
		unfilter(raw, offset, passBpl, sh, pixelBytes);
		const [row0, col0, rowStep, colStep] = PASSES[pass]!;
		for (let sy = 0; sy < sh; sy++) {
			const src = offset + sy * passBpl;
			const dst = (row0 + sy * rowStep) * bpl;
			for (let sx = 0; sx < sw; sx++) {
				const col = col0 + sx * colStep;
				if (bits >= 8) {
					const n = bits >> 3;
					for (let k = 0; k < n; k++) out[dst + col * n + k] = raw[src + sx * n + k]!;
				} else {
					const from = sx * bits;
					const to = col * bits;
					const value = (raw[src + (from >> 3)]! >> (8 - bits - (from & 7))) & ((1 << bits) - 1);
					out[dst + (to >> 3)] |= value << (8 - bits - (to & 7));
				}
			}
		}
		offset += sh * (1 + passBpl);
	}
	return out;
}

/**
 * Inflates `data` into a buffer of exactly `size` bytes. Stops as soon as the output would pass `size`, so a
 * decompression bomb never gets more than that, and takes the data in one pass without a second copy.
 */
async function inflateExact(data: Uint8Array, size: number, label: string, signal?: AbortSignal): Promise<Buffer> {
	const out = Buffer.allocUnsafe(size);
	let filled = 0;
	const stream = createInflate();
	stream.end(data);
	try {
		for await (const part of stream as AsyncIterable<Buffer>) {
			if (signal?.aborted) {
				stream.destroy();
				signal.throwIfAborted();
			}
			if (filled + part.length > size) {
				stream.destroy();
				throw new PngError(`the data of ${label} inflates to more than the ${size} bytes its size allows`);
			}
			part.copy(out, filled);
			filled += part.length;
		}
	} catch (error) {
		if (error instanceof PngError || signal?.aborted) throw error;
		throw new PngError(`the data of ${label} is corrupt`);
	}
	if (filled !== size) throw new PngError(`the data of ${label} is ${filled} bytes, expected ${size}`);
	return out;
}

/** A zlib stream collected from consecutive IDAT or fdAT chunks, as a range of the shared store. */
type Stream = { start: number; end: number };

type Control = { x: number; y: number; width: number; height: number; delay: number; dispose: number; blend: number; stream: Stream };

/**
 * Parses a PNG or APNG, checks every size the file claims against the limits in `check` before inflating, and
 * decodes the pixel data (not yet to RGBA; `UPNG.toRGBA8` does that). Throws `PngError` for a file that is malformed
 * or that would inflate to more than its headers allow. Ancillary chunks (text, color profile, gamma, ...) are
 * ignored; only the palette, transparency and APNG chunks are read.
 *
 * Frames must lie inside the canvas. A frame that is also the default image (its fcTL comes before IDAT) must cover
 * the whole canvas; when the default image is a separate poster (fcTL after IDAT), the first frame comes from its
 * fdAT chunks and may be any rectangle: it is then drawn onto a transparent canvas.
 */
export async function readPng(buf: Uint8Array, check: PngCheck, maxFrames = 1000, signal?: AbortSignal): Promise<PngImage> {
	signal?.throwIfAborted();
	if (buf.length < 8 || SIGNATURE.some((byte, i) => buf[i] !== byte)) throw new PngError("the PNG signature is wrong");
	let header: Header | undefined;
	let palette: Uint8Array | undefined;
	let transparency: Uint8Array | undefined;
	let animated = false;
	let sawEnd = false;
	// All IDAT and fdAT bytes are copied one after the other into one store, so many tiny chunks cost no objects.
	let store: Buffer | undefined;
	let written = 0;
	let open: Stream | undefined;
	const idat: Stream = { start: 0, end: 0 };
	let sawIdat = false;
	const controls: Control[] = [];
	const append = (stream: Stream, data: Uint8Array) => {
		if (stream !== open) {
			if (stream.end > stream.start) throw new PngError("the image data chunks are not consecutive");
			stream.start = stream.end = written;
			open = stream;
		}
		store ??= Buffer.allocUnsafe(buf.length);
		store.set(data, written);
		written += data.length;
		stream.end = written;
	};
	let first = true;
	for (const { type, data } of walk(buf)) {
		if (first && type !== "IHDR") throw new PngError("the header chunk is missing");
		first = false;
		if (type === "IHDR") {
			if (header) throw new PngError("more than one header chunk");
			header = parseHeader(data);
		} else if (!header) {
			continue;
		} else if (type === "PLTE") {
			if (sawIdat) continue;
			if (data.length === 0 || data.length % 3 !== 0 || data.length > 768) throw new PngError("the palette has the wrong size");
			palette = data;
		} else if (type === "tRNS") {
			if (!sawIdat) transparency = data;
		} else if (type === "acTL") {
			if (data.length >= 8) animated = true;
		} else if (type === "IDAT") {
			sawIdat = true;
			append(idat, data);
		} else if (type === "fcTL" && animated) {
			if (data.length < 26) throw new PngError("a frame control chunk is too short");
			if (controls.length >= maxFrames) throw new PngError(`too many frames (more than ${maxFrames})`);
			const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
			const denominator = view.getUint16(22);
			controls.push({
				width: view.getUint32(4),
				height: view.getUint32(8),
				x: view.getUint32(12),
				y: view.getUint32(16),
				delay: Math.round((view.getUint16(20) / (denominator === 0 ? 100 : denominator)) * 1000),
				dispose: data[24]!,
				blend: data[25]!,
				// Only a frame control chunk ahead of the IDAT chunks makes the default image the first frame.
				stream: controls.length === 0 && !sawIdat ? idat : { start: 0, end: 0 },
			});
		} else if (type === "fdAT" && animated) {
			const current = controls[controls.length - 1];
			if (current && current.stream !== idat && data.length >= 4) append(current.stream, data.subarray(4));
		} else if (type === "IEND") {
			sawEnd = true;
		}
	}
	if (!header) throw new PngError("the header chunk is missing");
	if (!sawEnd) throw new PngError("the file ends before the end chunk");
	const { width, height, ctype, depth, interlace, bits } = header;
	if (ctype === 3 && !palette) throw new PngError("the palette is missing");
	// An acTL without any fcTL is a still image.
	if (controls.length === 0) animated = false;
	check(width, height, animated ? controls.length : 1);

	const full = { x: 0, y: 0, width, height };
	const wholeCanvas = (c: Control) => c.x === 0 && c.y === 0 && c.width === width && c.height === height;
	if (animated) {
		controls.forEach((c, i) => {
			if (c.width < 1 || c.height < 1 || c.x + c.width > width || c.y + c.height > height) {
				throw new PngError(`frame ${i + 1} lies outside the ${width}x${height} canvas`);
			}
			if (c.dispose > 2 || c.blend > 1) throw new PngError(`frame ${i + 1} has an unknown dispose or blend method`);
		});
		if (controls[0]!.stream === idat && !wholeCanvas(controls[0]!)) throw new PngError("the first frame does not cover the whole canvas");
		// Disposing to the previous frame means nothing before the first frame, so it counts as clearing the area.
		if (controls[0]!.dispose === 2) controls[0]!.dispose = 1;
	}

	const image: PngImage = { width, height, depth, ctype, tabs: {}, frames: [], data: new Uint8Array(0) };
	// upng-js reads low-depth gray rows as one continuous bit stream and so gets every row wrong whose width is not a
	// multiple of 8 pixels. As an indexed image (a gray palette) the same rows convert correctly.
	if (ctype === 3) {
		image.tabs.PLTE = palette;
		if (transparency) image.tabs.tRNS = transparency.subarray(0, Math.min(transparency.length, palette!.length / 3));
	} else if (ctype === 0 && depth < 8) {
		const levels = 1 << depth;
		image.ctype = 3;
		image.tabs.PLTE = Uint8Array.from({ length: levels * 3 }, (_, i) => Math.round((Math.floor(i / 3) * 255) / (levels - 1)));
		const key = transparency && transparency.length >= 2 ? (transparency[0]! << 8) | transparency[1]! : levels;
		if (key < levels) image.tabs.tRNS = Uint8Array.from({ length: key + 1 }, (_, i) => (i === key ? 0 : 255));
	} else if (transparency) {
		const word = (i: number) => (transparency[i]! << 8) | transparency[i + 1]!;
		if (ctype === 0 && transparency.length >= 2) image.tabs.tRNS = word(0);
		if (ctype === 2 && transparency.length >= 6) image.tabs.tRNS = [word(0), word(2), word(4)];
	}
	if (animated) image.tabs.acTL = { num_frames: controls.length, num_plays: 0 };

	const streams = animated ? controls.map((c) => ({ rect: c, stream: c.stream })) : [{ rect: undefined, stream: idat }];
	for (let i = 0; i < streams.length; i++) {
		signal?.throwIfAborted();
		const { rect, stream } = streams[i]!;
		const fw = rect?.width ?? width;
		const fh = rect?.height ?? height;
		const compressed = store ? store.subarray(stream.start, stream.end) : Buffer.alloc(0);
		const raw = await inflateExact(compressed, rawSize(fw, fh, bits, interlace), animated ? `frame ${i + 1}` : "the image", signal);
		image.frames.push({
			rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : full,
			delay: rect?.delay ?? 0,
			dispose: rect?.dispose ?? 0,
			blend: rect?.blend ?? 0,
			data: plainRows(raw, fw, fh, bits, interlace),
		});
	}
	image.data = image.frames[0]!.data;
	if (!animated) image.frames = [];
	else if (!wholeCanvas(controls[0]!)) toCanvasRgba(image);
	return image;
}

/**
 * Converts every frame to RGBA and pads the first one, which covers only part of the canvas, to the whole canvas with
 * transparent pixels, because `UPNG.toRGBA8` takes the first frame as the canvas.
 */
function toCanvasRgba(image: PngImage): void {
	const { width, height } = image;
	image.frames.forEach((frame, i) => {
		const { x, y, width: fw, height: fh } = frame.rect;
		const pixels = UPNG.toRGBA8.decodeImage(frame.data, fw, fh, image);
		if (i === 0) {
			const canvas = new Uint8Array(width * height * 4);
			for (let row = 0; row < fh; row++) canvas.set(pixels.subarray(row * fw * 4, (row + 1) * fw * 4), ((y + row) * width + x) * 4);
			frame.data = canvas;
			frame.rect = { x: 0, y: 0, width, height };
		} else {
			frame.data = pixels;
		}
	});
	image.ctype = 6;
	image.depth = 8;
	image.tabs = { acTL: image.tabs.acTL };
	image.data = image.frames[0]!.data;
}
