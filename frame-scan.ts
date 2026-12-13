// Cheap walks over the GIF and WebP containers that count frames before the decoder libraries run.
//
// omggif builds one object per image descriptor while it constructs a `GifReader`, and node-webpmux builds one
// per ANMF chunk inside `Image.load`, so a file of many tiny frames costs memory and time before any frame limit
// could be applied afterwards. These walks follow the same block and chunk boundaries as the libraries (including
// padding and the way a truncated block is read) but keep nothing except a counter, and stop as soon as the
// counter goes past the limit. Where the walk meets something the library would reject, it stops quietly and
// leaves the error to the library. This file imports no pi packages.

export type ContainerScan = {
	/** Canvas size when the container header was readable, otherwise 0. */
	width: number;
	height: number;
	/** Frames found; the walk stops at `limit + 1`, so this is never larger than that. */
	frames: number;
	/** True when more than `limit` frames were found. */
	exceeded: boolean;
};

/** Mirrors how omggif walks blocks: header, logical screen descriptor, global palette, then blocks up to the trailer. */
export function scanGif(buf: Uint8Array, limit: number): ContainerScan {
	const none: ContainerScan = { width: 0, height: 0, frames: 0, exceeded: false };
	if (buf.length < 13) return none;
	const signature = String.fromCharCode(...buf.subarray(0, 6));
	if (signature !== "GIF87a" && signature !== "GIF89a") return none;
	const width = buf[6]! | (buf[7]! << 8);
	const height = buf[8]! | (buf[9]! << 8);
	const pf0 = buf[10]!;
	let p = 13;
	if (pf0 >> 7) p += (1 << ((pf0 & 7) + 1)) * 3;
	let frames = 0;
	/** Skips data sub-blocks up to and including the zero terminator. False when a size byte is missing. */
	const skipSubBlocks = (): boolean => {
		for (;;) {
			const size = buf[p++];
			if (size === undefined) return false;
			if (size === 0) return true;
			p += size;
		}
	};
	while (p < buf.length) {
		const label = buf[p++];
		if (label === 0x3b) break;
		if (label === 0x21) {
			const kind = buf[p++];
			if (kind === 0xff) {
				// A regular application block (including NETSCAPE2.0) is a sub-block chain.
				// For a nonstandard identifier length omggif instead skips a fixed 17 bytes.
				if (buf[p] !== 11) p += 17;
				else if (!skipSubBlocks()) break;
			} else if (kind === 0xf9) {
				if (buf[p++] !== 0x04 || buf[p + 4] !== 0) break;
				p += 5;
			} else if (kind === 0xfe) {
				if (!skipSubBlocks()) break;
			} else {
				break;
			}
		} else if (label === 0x2c) {
			p += 8; // x, y, width, height
			const pf2 = buf[p++] ?? 0;
			if (pf2 >> 7) p += (1 << ((pf2 & 7) + 1)) * 3;
			p++; // minimum code size
			if (!skipSubBlocks()) break;
			frames++;
			if (frames > limit) return { width, height, frames, exceeded: true };
		} else {
			break;
		}
	}
	return { width, height, frames, exceeded: false };
}

const ZERO_FOURCC = "\x00\x00\x00\x00";

/**
 * Mirrors how node-webpmux walks RIFF chunks: a 12-byte file header (the RIFF size is ignored), then 8-byte chunk
 * headers; a chunk's payload is skipped by its stated size even past the end of the buffer, plus one padding byte
 * when the size is odd. A first chunk that is VP8 or VP8L ends the walk, as does a zero chunk name or the end.
 */
export function scanWebp(buf: Buffer, limit: number): ContainerScan {
	let width = 0;
	let height = 0;
	let frames = 0;
	let cursor = 12;
	let first = true;
	let sawExtended = false;
	while (cursor + 8 <= buf.length) {
		const name = buf.toString("latin1", cursor, cursor + 4);
		const size = buf.readUInt32LE(cursor + 4);
		const payload = cursor + 8;
		if (name === ZERO_FOURCC) break;
		if (first && (name === "VP8 " || name === "VP8L")) break;
		if (name === "VP8X" && !sawExtended) {
			sawExtended = true;
			// 1 byte of flags, 3 reserved, then the canvas width and height minus one in 3 bytes each.
			if (size >= 10 && payload + 10 <= buf.length) {
				width = buf.readUIntLE(payload + 4, 3) + 1;
				height = buf.readUIntLE(payload + 7, 3) + 1;
			}
		} else if (name === "ANMF") {
			frames++;
			if (frames > limit) return { width, height, frames, exceeded: true };
		}
		cursor = payload + size + (size & 1);
		first = false;
	}
	return { width, height, frames, exceeded: false };
}
