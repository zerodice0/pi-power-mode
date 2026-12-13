// Pure layout and drawing of the particle dots, so that the editor only decides when to draw.
import { MAX_PNG_PIXELS } from "./kitty.ts";

/** Dots are 3..6 px wide for an 18 px tall cell (scaled for other cell sizes); the largest sets the image margin. */
export const DOT_MIN_PX = 3;
export const DOT_MAX_PX = 6;
/** Dots start on the top edge of the cursor cell so they are visible right away. */
export const DOT_SPAWN_LIFT = 0.45;

export type DotParticle = { x: number; y: number; size: number; rgb: [number, number, number]; life: number; maxLife: number };
export type DotCursor = { row: number; col: number; width: number };

export type DotImage = {
	/** First screen column of the image, and how many columns and rows it spans. */
	col: number;
	cols: number;
	rows: number;
	width: number;
	height: number;
	/** PNG scanlines: every row is a zero filter byte followed by `width` RGBA pixels, ready for deflate. */
	scanlines: Uint8Array;
};

/**
 * Draws the particles as dots into one transparent image that hangs from the first sky row and covers only the
 * bounding box of the dots. The cursor cell is never painted. `cellW` and `cellH` must be sane pixel sizes
 * (see `validCellSize`); returns undefined when nothing is visible or the image would exceed `MAX_PNG_PIXELS`.
 */
export function drawDotImage(
	particles: readonly DotParticle[],
	cellW: number,
	cellH: number,
	screenCols: number,
	screenRows: number,
	cursor: DotCursor,
): DotImage | undefined {
	const cw = Math.max(1, Math.round(cellW));
	const ch = Math.max(1, Math.round(cellH));
	// Dot sizes are written for an 18 px tall cell; scale them for HiDPI cells.
	const unit = ch / 18;
	const margin = DOT_MAX_PX * unit;
	type Dot = { cx: number; cy: number; size: number; rgb: [number, number, number]; a: number };
	const dots: Dot[] = [];
	let minCol = Infinity;
	let maxCol = -Infinity;
	let maxRow = -Infinity;
	for (const p of particles) {
		const cx = (p.x + 0.5) * cw;
		const cy = (p.y + 0.5 - DOT_SPAWN_LIFT) * ch;
		if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
		const col = Math.floor(cx / cw);
		const row = Math.floor(cy / ch);
		if (row < 0 || row >= screenRows || col < 0 || col >= screenCols) continue;
		dots.push({ cx, cy, size: Math.max(2, Math.round(p.size * unit)), rgb: p.rgb, a: Math.round(255 * (0.35 + 0.65 * (p.life / p.maxLife))) });
		minCol = Math.min(minCol, Math.floor((cx - margin) / cw));
		maxCol = Math.max(maxCol, Math.floor((cx + margin) / cw));
		maxRow = Math.max(maxRow, Math.floor((cy + margin) / ch));
	}
	if (dots.length === 0) return undefined;
	const col0 = Math.max(0, minCol);
	const cols = Math.min(screenCols - 1, maxCol) - col0 + 1;
	const rows = Math.min(screenRows - 1, maxRow) + 1;
	if (cols < 1 || rows < 1) return undefined;
	const w = cols * cw;
	const h = rows * ch;
	// Checked before the allocation: the cell size and the terminal size both come from the terminal.
	if (!(w * h <= MAX_PNG_PIXELS)) return undefined;
	const rowBytes = w * 4 + 1;
	const scanlines = new Uint8Array(h * rowBytes);
	const left = col0 * cw;
	for (const d of dots) {
		const x0 = Math.round(d.cx - d.size / 2);
		const y0 = Math.round(d.cy - d.size / 2);
		for (let y = Math.max(y0, 0); y < Math.min(y0 + d.size, h); y++) {
			const cursorRow = Math.floor(y / ch) === cursor.row;
			for (let x = x0; x < x0 + d.size; x++) {
				const ix = x - left;
				if (ix < 0 || ix >= w) continue;
				if (cursorRow) {
					const cell = Math.floor(x / cw);
					if (cell >= cursor.col && cell < cursor.col + cursor.width) continue;
				}
				// Round the corners of the larger dots.
				if (d.size >= 3 && (x === x0 || x === x0 + d.size - 1) && (y === y0 || y === y0 + d.size - 1)) continue;
				const o = y * rowBytes + 1 + ix * 4;
				scanlines[o] = d.rgb[0];
				scanlines[o + 1] = d.rgb[1];
				scanlines[o + 2] = d.rgb[2];
				scanlines[o + 3] = Math.max(scanlines[o + 3]!, d.a);
			}
		}
	}
	return { col: col0, cols, rows, width: w, height: h, scanlines };
}
