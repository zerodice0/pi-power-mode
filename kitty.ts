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
	return kittyPngSequence(png, "T", `C=1,c=${columns},r=${rows},i=${imageId},z=${KITTY_Z}`);
}

/** `png` is the file, or its base64 text when it is sent more than once. */
export function kittyPngSequence(png: Buffer | string, action: "T" | "t" | "f", params: string): string {
	const b64 = typeof png === "string" ? png : png.toString("base64");
	const first = `\x1b_Ga=${action},f=100,q=2,${params}`;
	const CHUNK = 4096;
	// Keep the legacy transmit-and-display sequence unchanged.
	if (b64.length <= CHUNK) return `${first}${action === "T" ? "" : ",m=0"};${b64}\x1b\\`;
	const next = action === "f" ? "\x1b_Gq=2,a=f" : action === "t" ? "\x1b_Gq=2" : "\x1b_G";
	let out = `${first},m=1;${b64.slice(0, CHUNK)}\x1b\\`;
	for (let off = CHUNK; off < b64.length; off += CHUNK) {
		const end = off + CHUNK;
		out += `${next}${action === "T" ? "" : ","}m=${end < b64.length ? 1 : 0};${b64.slice(off, end)}\x1b\\`;
	}
	return out;
}
