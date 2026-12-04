import { deflateSync } from "node:zlib";

// Kitty z-index: negative draws the dots under text (glyph pixels always win) but above cell backgrounds.
export const KITTY_Z = -1;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), body.length + 4);
	return out;
}

/** Encode straight-alpha RGBA pixels as a PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
	const stride = width * 4;
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0;
		raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	}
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
