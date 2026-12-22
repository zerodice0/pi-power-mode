import { crc32, deflateSync } from "node:zlib";

// Kitty z-index: negative draws the dots under text (glyph pixels always win) but above cell backgrounds.
export const KITTY_Z = -1;

function pngChunk(type: string, data: Buffer): Buffer {
	const out = Buffer.allocUnsafe(data.length + 12);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
	return out;
}

/** Most pixels `encodePng` accepts, so a bad size cannot make it allocate gigabytes. */
export const MAX_PNG_PIXELS = 4 * 1024 * 1024;

/** Encode straight-alpha RGBA pixels as a PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_PNG_PIXELS) {
		throw new RangeError(`PNG size ${width}x${height} is outside 1..${MAX_PNG_PIXELS} pixels`);
	}
	const stride = width * 4;
	if (rgba.length !== height * stride) throw new RangeError("PNG pixel data does not match the size");
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** Kitty "transmit and display" command: no cursor move, fixed cell box, stable image id, z-index. */
export function kittyImageSequence(png: Buffer, imageId: number, columns: number, rows: number): string {
	const b64 = png.toString("base64");
	const params = `a=T,f=100,q=2,C=1,c=${columns},r=${rows},i=${imageId},z=${KITTY_Z}`;
	const CHUNK = 4096;
	if (b64.length <= CHUNK) return `\x1b_G${params};${b64}\x1b\\`;
	let out = "";
	for (let off = 0; off < b64.length; off += CHUNK) {
		const chunk = b64.slice(off, off + CHUNK);
		const more = off + CHUNK < b64.length ? 1 : 0;
		out += off === 0 ? `\x1b_G${params},m=${more};${chunk}\x1b\\` : `\x1b_Gm=${more};${chunk}\x1b\\`;
	}
	return out;
}
