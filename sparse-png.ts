// Writes an RGBA PNG that is almost entirely transparent straight as a compressed stream. The particle image changes
// on every tick, and nearly all of it is empty: instead of filling a raster and having zlib search it, the caller
// names the few painted runs in reading order and the empty bytes between them become run-length codes. The Huffman
// code is a constant tuned for such images, so no statistics are gathered either.
import { crc32 } from "node:zlib";

/** Code lengths for literals and match lengths: long empty runs (285) and zero bytes are by far the most common. */
const LITERAL_LENGTHS = (() => {
	const lengths = new Uint8Array(286).fill(7);
	lengths.fill(10, 0, 256);
	lengths.fill(14, 1, 64); // particle colors and alphas are never this dark
	lengths[0] = 4;
	lengths[64] = 7;
	lengths[128] = lengths[192] = 9;
	lengths[255] = 6;
	lengths[256] = 14;
	lengths.fill(8, 257, 281);
	for (const symbol of [258, 262, 265, 267, 269, 270, 271, 273]) lengths[symbol] = 6;
	lengths[275] = 7;
	lengths[285] = 1;
	return lengths;
})();
/** Distances: 1 repeats an empty byte, 4 the pixel to the left, and 257..8192 is usually the row above. */
const DISTANCE_LENGTHS = Uint8Array.from({ length: 30 }, (_, i) => (i === 0 ? 1 : i === 3 ? 2 : i < 12 ? 8 : i < 16 || i > 24 ? 7 : 6));

/** Canonical Huffman codes, bit-reversed because deflate stores codes from the top bit down. */
function huffmanCodes(lengths: Uint8Array): Uint16Array {
	const codes = new Uint16Array(lengths.length);
	let code = 0;
	for (let bits = 1; bits <= 15; bits++, code <<= 1) {
		for (let symbol = 0; symbol < lengths.length; symbol++) {
			if (lengths[symbol] !== bits) continue;
			let reversed = 0;
			for (let i = 0; i < bits; i++) reversed |= ((code >> i) & 1) << (bits - 1 - i);
			codes[symbol] = reversed;
			code++;
		}
	}
	return codes;
}

const LITERALS = huffmanCodes(LITERAL_LENGTHS);
const DISTANCES = huffmanCodes(DISTANCE_LENGTHS);

// Code plus extra bits for every match length 3..258.
const MATCH_BITS = new Uint16Array(259);
const MATCH_SIZE = new Uint8Array(259);
for (let symbol = 257, length = 3; symbol < 285; symbol++) {
	const extra = symbol < 265 ? 0 : (symbol - 261) >> 2;
	for (let i = 0; i < 1 << extra && length < 258; i++, length++) {
		MATCH_BITS[length] = LITERALS[symbol]! | (i << LITERAL_LENGTHS[symbol]!);
		MATCH_SIZE[length] = LITERAL_LENGTHS[symbol]! + extra;
	}
}
MATCH_BITS[258] = LITERALS[285]!;
MATCH_SIZE[258] = LITERAL_LENGTHS[285]!;

// Combine a repeated-byte match with distance 1 or 4, both of which fit with the length in one `put`.
const REPEAT_ZERO_BITS = MATCH_BITS.map((bits, i) => bits | (DISTANCES[0]! << MATCH_SIZE[i]!));
const REPEAT_PIXEL_BITS = MATCH_BITS.map((bits, i) => bits | (DISTANCES[3]! << MATCH_SIZE[i]!));

// Both length 258 and distance 1 have all-zero codes in these tables.
const EMPTY_SIZE = LITERAL_LENGTHS[285]! + DISTANCE_LENGTHS[0]!;

const MAX_DISTANCE = 32768;
const ADLER = 65521;
const DATA_START = 41;

// A single probe can reuse a color run that was interrupted by a different dot in the previous row.
const RUN_CACHE_SIZE = 512;
const cachedColors = new Int32Array(RUN_CACHE_SIZE);
const cachedOffsets = new Int32Array(RUN_CACHE_SIZE);
const cachedLengths = new Uint16Array(RUN_CACHE_SIZE);
let offset = 0;

let out = Buffer.alloc(0);
let pos = 0;
let bitBuffer = 0;
let bitCount = 0;
/** Empty bytes seen but not written yet. */
let empty = 0;
let adlerA = 1;
let adlerB = 0;

/** Appends up to 16 bits. */
function put(bits: number, size: number): void {
	bitBuffer |= bits << bitCount;
	bitCount += size;
	if (bitCount >= 16) {
		out[pos++] = bitBuffer;
		out[pos++] = bitBuffer >>> 8;
		bitBuffer >>>= 16;
		bitCount -= 16;
	}
}

function writeBlockHeader(): void {
	put(1 | (2 << 1), 3); // the last block, with its own Huffman codes
	put(LITERAL_LENGTHS.length - 257, 5);
	put(DISTANCE_LENGTHS.length - 1, 5);
	// The code lengths are themselves coded: "repeat the previous length" gets one bit.
	const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1];
	const sizes = new Uint8Array(19);
	sizes[16] = 1;
	for (const length of [1, 4, 6, 7, 8, 10, 14]) sizes[length] = 4;
	sizes[2] = sizes[9] = 5;
	const codes = huffmanCodes(sizes);
	put(order.length - 4, 4);
	for (const symbol of order) put(sizes[symbol]!, 3);
	const all = [...LITERAL_LENGTHS, ...DISTANCE_LENGTHS];
	for (let i = 0; i < all.length; ) {
		const length = all[i++]!;
		put(codes[length]!, sizes[length]!);
		let repeat = 0;
		while (all[i + repeat] === length) repeat++;
		for (; repeat >= 3; ) {
			const n = Math.min(repeat, 6);
			put(codes[16]!, sizes[16]!);
			put(n - 3, 2);
			repeat -= n;
			i += n;
		}
	}
}

/** Everything before the first pixel: signature, chunk headers, zlib header and the constant block header. */
const PREFIX = (() => {
	out = Buffer.alloc(256);
	out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
	out.write("IHDR", 12, "latin1");
	out[24] = 8; // bit depth
	out[25] = 6; // RGBA
	out.write("IDAT", 37, "latin1");
	out[DATA_START] = 0x78;
	out[DATA_START + 1] = 0x01;
	pos = DATA_START + 2;
	writeBlockHeader();
	return { bytes: Buffer.from(out.subarray(0, pos)), bitBuffer, bitCount };
})();
const IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/**
 * Starts an image. `runs` counts the source spans: all their start and end positions bound the number of final
 * painted runs. The caller describes the zero filter bytes and the painted or empty pixels in reading order.
 */
export function startPng(width: number, height: number, runs: number): void {
	// Each final run and the preceding gap need at most 16 bytes, plus full 256-byte matches (up to 5 bytes each).
	const capacity = 512 + Math.ceil((height * (width * 4 + 1)) / 256) * 5 + runs * 32;
	if (out.length < capacity) out = Buffer.allocUnsafe(capacity);
	out.set(PREFIX.bytes);
	out.writeUInt32BE(width, 16);
	out.writeUInt32BE(height, 20);
	out.writeUInt32BE(crc32(out.subarray(12, 29)), 29);
	pos = PREFIX.bytes.length;
	bitBuffer = PREFIX.bitBuffer;
	bitCount = PREFIX.bitCount;
	empty = 0;
	offset = 0;
	cachedOffsets.fill(-MAX_DISTANCE - 1);
	adlerA = 1;
	adlerB = 0;
}

/** `bytes` empty bytes follow. */
export function skip(bytes: number): void {
	empty += bytes;
}

function flushEmpty(): void {
	let n = empty;
	empty = 0;
	offset += n;
	adlerB += n * adlerA;
	// The byte before a run is painted (or missing), so the first empty byte is written out and the rest repeat it.
	put(LITERALS[0]!, LITERAL_LENGTHS[0]!);
	n--;
	if (n >= 258) {
		const long = Math.floor(n / 258);
		const bits = long * EMPTY_SIZE;
		n -= long * 258;
		if (bitCount + bits < 16) bitCount += bits;
		else {
			out[pos++] = bitBuffer;
			out[pos++] = bitBuffer >>> 8;
			const total = bitCount + bits - 16;
			const end = pos + (total >>> 4) * 2;
			if (end > pos) out.fill(0, pos, end);
			pos = end;
			bitBuffer = 0;
			bitCount = total & 15;
		}
	}
	if (n >= 3) put(REPEAT_ZERO_BITS[n]!, MATCH_SIZE[n]! + DISTANCE_LENGTHS[0]!);
	else for (; n > 0; n--) put(LITERALS[0]!, LITERAL_LENGTHS[0]!);
}

/**
 * Adler-32 over `count` equal pixels, in closed form. Each run is at most one dot wide, so the
 * unreduced A is at most 65520 + 85 * 4 * 255; even at the pixel limit B stays below 2^53.
 */
function checksum(count: number, r: number, g: number, b: number, a: number): void {
	const sum = r + g + b + a;
	adlerB += count * (4 * adlerA + 4 * r + 3 * g + 2 * b + a + 2 * sum * (count - 1));
	adlerA = (adlerA + count * sum) % ADLER;
}

/** `count` pixels of one color. */
export function pixels(count: number, r: number, g: number, b: number, a: number): void {
	if (empty > 0) flushEmpty();
	checksum(count, r, g, b, a);
	const color = r | (g << 8) | (b << 16) | (a << 24);
	const slot = Math.imul(color ^ (color >>> 13), 0x9e3779b1) >>> 23;
	const distance = offset - cachedOffsets[slot]!;
	let bytes = count * 4;
	const take = Math.min(bytes, cachedLengths[slot]!, 256);
	cachedOffsets[slot] = offset;
	cachedLengths[slot] = Math.min(bytes, 256);
	offset += bytes;
	if (distance <= MAX_DISTANCE && cachedColors[slot] === color) {
		const code = distance - 1;
		const high = 31 - Math.clz32(code);
		const extra = code < 4 ? 0 : high - 1;
		const symbol = code < 4 ? code : (high << 1) + ((code >> extra) & 1);
		put(MATCH_BITS[take]!, MATCH_SIZE[take]!);
		put(DISTANCES[symbol]!, DISTANCE_LENGTHS[symbol]!);
		put(code & ((1 << extra) - 1), extra);
		bytes -= take;
	} else {
		cachedColors[slot] = color;
		put(LITERALS[r]!, LITERAL_LENGTHS[r]!);
		put(LITERALS[g]!, LITERAL_LENGTHS[g]!);
		put(LITERALS[b]!, LITERAL_LENGTHS[b]!);
		put(LITERALS[a]!, LITERAL_LENGTHS[a]!);
		bytes -= 4;
	}
	while (bytes > 0) {
		const n = Math.min(bytes, 256);
		put(REPEAT_PIXEL_BITS[n]!, MATCH_SIZE[n]! + DISTANCE_LENGTHS[3]!);
		bytes -= n;
	}
}

/** Finishes the image. The result is a view of a shared buffer: use it before the next `startPng`. */
export function finishPng(): Buffer {
	if (empty > 0) flushEmpty();
	put(LITERALS[256]!, LITERAL_LENGTHS[256]!);
	for (; bitCount > 0; bitCount -= 8, bitBuffer >>>= 8) out[pos++] = bitBuffer;
	bitCount = 0;
	out.writeUInt16BE(adlerB % ADLER, pos);
	out.writeUInt16BE(adlerA, pos + 2);
	pos += 4;
	out.writeUInt32BE(pos - DATA_START, 33);
	out.writeUInt32BE(crc32(out.subarray(37, pos)), pos);
	out.set(IEND, pos + 4);
	return out.subarray(0, pos + 4 + IEND.length);
}
