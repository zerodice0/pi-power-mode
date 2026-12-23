// Pure layout and drawing of the particle dots, so that the editor only decides when to draw.
import { MAX_PNG_PIXELS } from "./kitty.ts";
import { finishPng, pixels, skip, startPng } from "./sparse-png.ts";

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
	/** RGBA PNG in a shared buffer: use it before the next call. */
	png: Buffer;
};

type Dot = {
	cx: number; y: number; size: number; r: number; g: number; b: number; a: number;
};

// Reused between frames, so a tick allocates next to nothing.
const dots: Dot[] = [];
/** First run of every pixel row, or -1. */
let heads = new Int32Array(256);
let tails = new Int32Array(256);
// A run is one dot's painted pixels on one row; the runs of a row form a list sorted by start.
let runNext = new Int32Array(1024);
let runStart = new Int32Array(1024);
let runEnd = new Int32Array(1024);
let runDot = new Int32Array(1024);
let runs = 0;
const image = { col: 0, cols: 0, rows: 0, firstY: 0, lastY: 0 };
// Newest dot and highest alpha packed per pixel, allocated only for overlapping runs.
let overlap = new Uint32Array(128);
let raster = new Uint8Array(0);

function addRun(row: number, start: number, end: number, dot: number): void {
	if (start >= end) return;
	if (runs === runNext.length) {
		const grow = (old: Int32Array<ArrayBuffer>) => {
			const bigger = new Int32Array(old.length * 2);
			bigger.set(old);
			return bigger;
		};
		runNext = grow(runNext);
		runStart = grow(runStart);
		runEnd = grow(runEnd);
		runDot = grow(runDot);
	}
	const run = runs++;
	runStart[run] = start;
	runEnd[run] = end;
	runDot[run] = dot;
	let before = -1;
	let next = heads[row]!;
	if (next < 0 || runStart[tails[row]!]! <= start) {
		if (next < 0) heads[row] = run;
		else runNext[tails[row]!] = run;
		tails[row] = run;
		runNext[run] = -1;
		return;
	}
	while (next >= 0 && runStart[next]! < start) {
		before = next;
		next = runNext[next]!;
	}
	runNext[run] = next;
	if (before < 0) heads[row] = run;
	else runNext[before] = run;
}

/** Two intersecting runs have at most three segments and need no per-pixel work. */
function paintPair(first: number, second: number, start: number, firstEnd: number, secondEnd: number): void {
	const a = runDot[first]!;
	const b = runDot[second]!;
	const p = dots[a]!;
	const q = dots[b]!;
	const middle = a > b ? p : q;
	const alpha = Math.max(p.a, q.a);
	const right = firstEnd > secondEnd ? p : q;
	let from = runStart[second]!;
	let to = Math.min(firstEnd, secondEnd);
	if (middle === p && alpha === p.a) from = start;
	if (middle === right && alpha === right.a) to = Math.max(firstEnd, secondEnd);
	if (from > start) pixels(from - start, p.r, p.g, p.b, p.a);
	pixels(to - from, middle.r, middle.g, middle.b, alpha);
	const end = Math.max(firstEnd, secondEnd);
	if (to < end) pixels(end - to, right.r, right.g, right.b, right.a);
}

/** Pack the newest color and highest alpha for each pixel. */
function blendRuns(first: number, stop: number, start: number, width: number): void {
	if (overlap.length < width) overlap = new Uint32Array(width);
	else overlap.fill(0, 0, width);
	for (let run = first; run !== stop; run = runNext[run]!) {
		const dot = runDot[run]!;
		const alpha = dots[dot]!.a;
		const to = runEnd[run]! - start;
		for (let x = runStart[run]! - start; x < to; x++) {
			const old = overlap[x]!;
			overlap[x] = (Math.max(dot, old >>> 8) << 8) | Math.max(alpha, old & 255);
		}
	}
}

function paintOverlap(first: number, stop: number, start: number, end: number): void {
	const width = end - start;
	blendRuns(first, stop, start, width);
	for (let x = 0; x < width; ) {
		const p = overlap[x]!;
		let to = x + 1;
		while (to < width && overlap[to] === p) to++;
		const { r, g, b } = dots[p >>> 8]!;
		pixels(to - x, r, g, b, p & 255);
		x = to;
	}
}

function prepareDotRows(
	particles: readonly DotParticle[],
	cw: number,
	ch: number,
	screenCols: number,
	screenRows: number,
	cursor: DotCursor,
	crop = false,
): boolean {
	// A sheet crops the painted pixels; unlike a viewport, it doesn't cull dots by their centers.
	const firstCol = crop ? -Infinity : 0;
	const firstRow = crop ? -Infinity : 0;
	const endRow = crop ? Infinity : screenRows;
	// Dot sizes are written for an 18 px tall cell; scale them for HiDPI cells.
	const unit = ch / 18;
	const margin = DOT_MAX_PX * unit;
	let count = 0;
	let firstY = Infinity;
	let lastY = 0;
	let minCol = Infinity;
	let maxCol = -Infinity;
	let maxRow = -Infinity;
	for (const p of particles) {
		const cx = (p.x + 0.5) * cw;
		const cy = (p.y + 0.5 - DOT_SPAWN_LIFT) * ch;
		if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
		const col = Math.floor(cx / cw);
		const row = Math.floor(cy / ch);
		if (row < firstRow || row >= endRow || col < firstCol || col >= screenCols) continue;
		const dot = (dots[count++] ??= { cx: 0, y: 0, size: 0, r: 0, g: 0, b: 0, a: 0 });
		dot.cx = cx;
		dot.size = Math.max(2, Math.round(p.size * unit));
		dot.y = Math.round(cy - dot.size / 2);
		firstY = Math.min(firstY, dot.y);
		lastY = Math.max(lastY, dot.y + dot.size);
		dot.r = p.rgb[0];
		dot.g = p.rgb[1];
		dot.b = p.rgb[2];
		dot.a = Math.round(255 * (0.35 + 0.65 * (p.life / p.maxLife)));
		minCol = Math.min(minCol, Math.floor((cx - margin) / cw));
		maxCol = Math.max(maxCol, Math.floor((cx + margin) / cw));
		maxRow = Math.max(maxRow, Math.floor((cy + margin) / ch));
	}
	if (count === 0) return false;
	const col0 = Math.max(firstCol, minCol);
	const cols = Math.min(screenCols - 1, maxCol) - col0 + 1;
	const rows = Math.min(screenRows - 1, maxRow) + 1;
	const low = crop ? firstY : 0;
	const w = cols * cw;
	const h = rows * ch;
	// Checked before anything is sized from it: the cell size and the terminal size both come from the terminal.
	if (cols < 1 || h <= low || !(w * (h - low) <= MAX_PNG_PIXELS)) return false;
	firstY = Math.max(low, firstY);
	lastY = Math.min(h, lastY);
	if (crop && lastY <= firstY) return false;
	const pixelRows = lastY - firstY;
	if (heads.length < pixelRows) {
		heads = new Int32Array(pixelRows);
		tails = new Int32Array(pixelRows);
	}
	heads.fill(-1, 0, pixelRows);
	runs = 0;
	const left = col0 * cw;
	const cursorTop = cursor.row * ch;
	const cursorLeft = cursor.col * cw - left;
	const cursorRight = cursorLeft + cursor.width * cw;
	for (let i = 0; i < count; i++) {
		const { cx, y: y0, size } = dots[i]!;
		const x0 = Math.round(cx - size / 2) - left;
		const top = Math.max(y0, low);
		const bottom = Math.min(y0 + size, h);
		for (let y = top; y < bottom; y++) {
			// Round the corners of the larger dots.
			const inset = size >= 3 && (y === y0 || y === y0 + size - 1) ? 1 : 0;
			const start = Math.max(x0 + inset, 0);
			const end = Math.min(x0 + size - inset, w);
			if (y >= cursorTop && y < cursorTop + ch && start < cursorRight && end > cursorLeft) {
				addRun(y - firstY, start, Math.min(end, cursorLeft), i);
				addRun(y - firstY, Math.max(start, cursorRight), end, i);
			} else {
				addRun(y - firstY, start, end, i);
			}
		}
	}

	image.col = col0;
	image.cols = cols;
	image.rows = rows;
	image.firstY = firstY;
	image.lastY = lastY;
	return true;
}

function writeRows(w: number, from: number, to: number, top: number, bottom: number, offsetX: number): void {
	const stride = w * 4 + 1;
	const right = w - offsetX;
	skip(top * stride);
	for (let y = from; y < to; y++) {
		skip(1); // no scanline filter
		let x = -offsetX;
		for (let run = heads[y]!; run >= 0; ) {
			const start = runStart[run]!;
			let end = runEnd[run]!;
			let next = runNext[run]!;
			skip((start - x) * 4);
			if (next >= 0 && runStart[next]! < end) {
				const after = runNext[next]!;
				const secondEnd = runEnd[next]!;
				if (after < 0 || runStart[after]! >= Math.max(end, secondEnd)) {
					paintPair(run, next, start, end, secondEnd);
					end = Math.max(end, secondEnd);
					next = after;
				} else {
					do {
						end = Math.max(end, runEnd[next]!);
						next = runNext[next]!;
					} while (next >= 0 && runStart[next]! < end);
					paintOverlap(run, next, start, end);
				}
			} else {
				const { r, g, b, a } = dots[runDot[run]!]!;
				pixels(end - start, r, g, b, a);
			}
			x = end;
			run = next;
		}
		skip((right - x) * 4);
	}
	skip(bottom * stride);
}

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
	if (!prepareDotRows(particles, cw, ch, screenCols, screenRows, cursor)) return undefined;
	const { col, cols, rows, firstY, lastY } = image;
	const width = cols * cw, height = rows * ch;
	startPng(width, height, runs);
	writeRows(width, 0, lastY - firstY, firstY, height - lastY, 0);
	return { col, cols, rows, width, height, png: finishPng() };
}

/** Bounds in cells (right and bottom exclusive) and the span budget for encoding this picture. */
export function dotFrameBounds(
	particles: readonly DotParticle[], cw: number, ch: number, cursor: DotCursor,
): { left: number; right: number; top: number; bottom: number; spans: number } | undefined {
	if (!prepareDotRows(particles, cw, ch, Infinity, Infinity, cursor, true) || !runs) return undefined;
	return preparedBounds(cw, ch);
}

function preparedBounds(cw: number, ch: number) {
	let minX = Infinity, maxX = 0, minY = Infinity, maxY = 0;
	for (let y = 0; y < image.lastY - image.firstY; y++) {
		const first = heads[y]!;
		if (first < 0) continue;
		minY = Math.min(minY, y);
		maxY = y + 1;
		minX = Math.min(minX, runStart[first]!);
		for (let run = first; run >= 0; run = runNext[run]!) maxX = Math.max(maxX, runEnd[run]!);
	}
	return {
		left: image.col + Math.floor(minX / cw), right: image.col + Math.ceil(maxX / cw),
		top: Math.floor((image.firstY + minY) / ch), bottom: Math.ceil((image.firstY + maxY) / ch), spans: runs,
	};
}

/** Appends one picture to an open PNG. The canvas must contain all runs found by `dotFrameBounds`. */
export function writeDotFrame(
	particles: readonly DotParticle[], cw: number, ch: number, cursor: DotCursor,
	{ col, row, width, height }: { col: number; row: number; width: number; height: number },
): void {
	if (!prepareDotRows(particles, cw, ch, Infinity, Infinity, cursor, true) || !runs) {
		skip(height * (width * 4 + 1));
		return;
	}
	const canvasY = row * ch;
	const firstY = Math.max(image.firstY, canvasY);
	const lastY = Math.min(image.lastY, canvasY + height);
	writeRows(width, firstY - image.firstY, lastY - image.firstY, firstY - canvasY,
		canvasY + height - lastY, (image.col - col) * cw);
}

/** Draw a cell-aligned atlas crop. The RGBA view is reused. */
export function rasterDotFrame(particles: readonly DotParticle[], cw: number, ch: number, cursor: DotCursor) {
	if (!prepareDotRows(particles, cw, ch, Infinity, Infinity, cursor, true) || !runs) return undefined;
	const { left: col, right, top: row, bottom } = preparedBounds(cw, ch);
	const cols = right - col, rows = bottom - row;
	const width = cols * cw, bytes = width * rows * ch * 4;
	if (raster.length < bytes) raster = new Uint8Array(bytes);
	else raster.fill(0, 0, bytes);
	const left = (col - image.col) * cw;
	const firstY = Math.max(image.firstY, row * ch);
	const lastY = Math.min(image.lastY, bottom * ch);
	const extraLeft = (1 - image.col) * cw;
	let caret = Infinity;
	for (let y = firstY; y < lastY; y++) {
		const first = heads[y - image.firstY]!;
		if (first < 0) continue;
		if (caret > 1 && y >= 0 && y < ch) {
			for (let run = first; run >= 0; run = runNext[run]!) {
				const x = Math.max(extraLeft, runStart[run]!);
				if (x >= runEnd[run]!) continue;
				caret = Math.min(caret, image.col + Math.floor(x / cw));
				break;
			}
		}
		blendRuns(first, -1, left, width);
		const line = (y - row * ch) * width * 4;
		for (let x = runStart[first]! - left; x < width; x++) {
			const ink = overlap[x]!;
			if (!ink) continue;
			const { r, g, b } = dots[ink >>> 8]!;
			const at = line + x * 4;
			raster[at] = r; raster[at + 1] = g; raster[at + 2] = b; raster[at + 3] = ink & 255;
		}
	}
	return { col, row, cols, rows, caret, rgba: raster.subarray(0, bytes) };
}
