import { dotFrameBounds, rasterDotFrame, writeDotFrame } from "./dots.ts";
import { encodePng, MAX_PNG_PIXELS } from "./kitty.ts";
import { advance, burst, type Particle } from "./particles.ts";
import { finishPng, startPng } from "./sparse-png.ts";

export type BurstSheet = {
	/** Canvas in cells; the caret cell is column `left`, row `up`. */
	cols: number; rows: number; left: number; up: number;
	width: number; height: number;
	/** The last picture is fully transparent. */
	frames: number;
	pngs: Buffer[];
	particles: readonly Particle[];
};

export type BurstPart = {
	/** Rectangle in cells, relative to the spawn cell. */
	col: number; row: number; cols: number; rows: number;
	/** Upper left of the rectangle in the atlas, in pixels. */
	x: number; y: number;
	/** First painted extra caret column, if this part needs clipping for a wide caret. */
	caret: number;
};
type Bounds = { left: number; right: number; top: number; bottom: number; spans: number };

function prepareBurst(cellW: number, cellH: number, intervalMs: number, caretWidth: number) {
	if (!Number.isInteger(cellW) || !Number.isInteger(cellH) || cellW < 1 || cellH < 1 || cellW * cellH > MAX_PNG_PIXELS) {
		throw new RangeError("Burst cell size is outside the PNG pixel limit");
	}
	const cursor = { col: 0, row: 0, width: caretWidth };
	const particles: Particle[] = [];
	burst(particles, cursor.col, cursor.row);

	// Preserve the spawn state so encoding can replay the same burst after its canvas is known.
	const working = particles.map(p => ({ ...p }));
	const pictures: (Bounds | undefined)[] = [];
	let col = 0, right = 1, row = 0, bottom = 1;
	do {
		const bounds = dotFrameBounds(working, cellW, cellH, cursor);
		if (bounds) {
			col = Math.min(col, bounds.left);
			right = Math.max(right, bounds.right);
			row = Math.min(row, bounds.top);
			bottom = Math.max(bottom, bounds.bottom);
		}
		pictures.push(bounds);
		advance(working, intervalMs);
	} while (working.length);
	pictures.push(undefined);

	const cols = right - col;
	const rows = bottom - row;
	const width = cols * cellW;
	const height = rows * cellH;
	if (width * height > MAX_PNG_PIXELS) throw new RangeError("Burst picture exceeds the PNG pixel limit");
	return {
		layout: { cols, rows, left: Math.abs(col), up: Math.abs(row), width, height, frames: pictures.length },
		canvas: { col, row, width, height }, cursor, particles, pictures,
	};
}

export function burstSheet(cellW: number, cellH: number, intervalMs: number, caretWidth: number): BurstSheet {
	const { layout, canvas, cursor, particles, pictures } = prepareBurst(cellW, cellH, intervalMs, caretWidth);
	const seed = particles.map(p => ({ ...p }));
	const pngs: Buffer[] = [];
	for (const bounds of pictures) {
		startPng(layout.width, layout.height, bounds?.spans ?? 0);
		writeDotFrame(particles, cellW, cellH, cursor, canvas);
		pngs.push(Buffer.from(finishPng()));
		advance(particles, intervalMs);
	}
	return { ...layout, pngs, particles: seed };
}

const KITTY_MAX_SIDE = 10_000;
let partPixels = new Uint8Array(0);
let atlasPixels = new Uint8Array(0);

type AtlasPart = BurstPart & { offset: number };

function packParts(parts: AtlasPart[], cw: number, ch: number) {
	parts.sort((a, b) => b.rows - a.rows || b.cols - a.cols);
	let widest = 0;
	for (const part of parts) widest = Math.max(widest, part.cols);
	const limit = Math.min(Math.floor(KITTY_MAX_SIDE / cw), Math.ceil(widest * 1.5));
	const shelves: { used: number; row: number }[] = [];
	let cols = 0, rows = 0;
	for (const part of parts) {
		let shelf: (typeof shelves)[number] | undefined;
		for (const s of shelves) if (s.used + part.cols <= limit && (!shelf || s.used > shelf.used)) shelf = s;
		if (!shelf) {
			shelf = { used: 0, row: rows };
			shelves.push(shelf);
			rows += part.rows;
		}
		part.x = shelf.used * cw;
		part.y = shelf.row * ch;
		shelf.used += part.cols;
		cols = Math.max(cols, shelf.used);
	}
	const width = cols * cw, height = rows * ch;
	if (width > KITTY_MAX_SIDE || height > KITTY_MAX_SIDE || width * height > MAX_PNG_PIXELS) {
		throw new RangeError("Burst atlas exceeds the PNG pixel limit");
	}
	return { width, height };
}

/** Pack each picture in one cell-aligned crop. */
export function burstAtlas(
	cw: number, ch: number, interval: number, caretWidth: number, seeds: readonly (readonly Particle[])[],
	firstFrame: number, endFrame = Infinity,
) {
	if (!Number.isInteger(cw) || !Number.isInteger(ch) || cw < 1 || ch < 1 ||
		cw > KITTY_MAX_SIDE || ch > KITTY_MAX_SIDE || cw * ch > MAX_PNG_PIXELS) {
		throw new RangeError("Burst cell size is outside the PNG pixel limit");
	}
	const cursor = { col: 0, row: 0, width: caretWidth };
	const parts: AtlasPart[] = [];
	let used = 0;
	const variants = seeds.map(seed => {
		const moving = endFrame > 1 ? seed.map(p => ({ ...p })) : undefined;
		const particles = moving ?? seed;
		const frames: (BurstPart | undefined)[] = [];
		for (let frame = 0; frame < endFrame && particles.length; frame++) {
			if (frame >= firstFrame) {
				const picture = rasterDotFrame(particles, cw, ch, cursor);
				if (!picture) frames.push(undefined);
				else {
					const { rgba, ...rect } = picture;
					const part = { ...rect, x: 0, y: 0, offset: used };
					used += rgba.length;
					if (used > MAX_PNG_PIXELS * 4) throw new RangeError("Burst atlas exceeds the PNG pixel limit");
					if (partPixels.length < used) {
						const buffer = new Uint8Array(Math.min(MAX_PNG_PIXELS * 4, Math.max(used, partPixels.length * 2)));
						buffer.set(partPixels.subarray(0, part.offset));
						partPixels = buffer;
					}
					partPixels.set(rgba, part.offset);
					parts.push(part);
					frames.push(part);
				}
			}
			if (moving) advance(moving, interval);
		}
		return frames;
	});
	// A small cell can put an entire spawn picture inside the masked caret.
	if (!parts.length) return { png: undefined, width: 0, height: 0, variants };
	const { width, height } = packParts(parts, cw, ch);
	const stride = width * 4, bytes = height * stride;
	if (atlasPixels.length < bytes) atlasPixels = new Uint8Array(bytes);
	else atlasPixels.fill(0, 0, bytes);
	for (const part of parts) {
		const span = part.cols * cw * 4;
		let source = part.offset, target = part.y * stride + part.x * 4;
		for (let y = 0; y < part.rows * ch; y++, source += span, target += stride) {
			atlasPixels.set(partPixels.subarray(source, source + span), target);
		}
	}
	return { png: encodePng(width, height, atlasPixels.subarray(0, bytes)), width, height, variants };
}
