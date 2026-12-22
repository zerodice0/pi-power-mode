import { dotFrameBounds, writeDotFrame } from "./dots.ts";
import { MAX_PNG_PIXELS } from "./kitty.ts";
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

export type AtlasPicture = {
	/** Upper left of the picture relative to the spawn cell. */
	col: number; row: number; cols: number; rows: number;
	/** Source y in pixels. Pictures are left aligned in the atlas. */
	y: number;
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

/** Store only the painted rows of each picture, stacking several independent clips in one PNG. */
export function burstAtlas(cellW: number, cellH: number, intervalMs: number, caretWidth: number, count: number) {
	const bursts = Array.from({ length: count }, () => prepareBurst(cellW, cellH, intervalMs, caretWidth));
	let width = 0, height = 0, spans = 0;
	const variants = bursts.map(({ pictures }) => pictures.map(bounds => {
		if (!bounds) return undefined;
		const cols = bounds.right - bounds.left;
		const rows = bounds.bottom - bounds.top;
		const picture: AtlasPicture = { col: bounds.left, row: bounds.top, cols, rows, y: height };
		width = Math.max(width, cols * cellW);
		height += rows * cellH;
		spans += bounds.spans;
		return picture;
	}));
	if (width * height > MAX_PNG_PIXELS) throw new RangeError("Burst atlas exceeds the PNG pixel limit");
	const particles = bursts.map(clip => clip.particles.map(p => ({ ...p })));
	startPng(width, height, spans);
	for (let i = 0; i < bursts.length; i++) {
		const { particles, cursor } = bursts[i]!;
		for (const picture of variants[i]!) {
			if (picture) writeDotFrame(particles, cellW, cellH, cursor, {
				col: picture.col, row: picture.row, width, height: picture.rows * cellH,
			});
			advance(particles, intervalMs);
		}
	}
	return { png: Buffer.from(finishPng()), width, height, variants, particles };
}
