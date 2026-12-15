import { DOT_GRID } from "./character.ts";
import type { Sprite } from "./sprite.ts";

export type CellSize = { widthPx: number; heightPx: number };

/** Cell height for drawing the character grid at its native size. */
const REFERENCE_CELL_HEIGHT = 18;

/**
 * Cell sizes the terminal may report (in pixels) that are still plausible. The size comes from the terminal's reply,
 * and everything drawn is sized from it, so anything outside this range is treated as unusable.
 */
export const MIN_CELL_PX = 1;
export const MAX_CELL_PX = 256;

/** The rounded cell size, or undefined when the terminal reported something that is not a usable size. */
export function validCellSize(cell: CellSize | undefined): CellSize | undefined {
	if (!cell) return undefined;
	const widthPx = Math.round(cell.widthPx);
	const heightPx = Math.round(cell.heightPx);
	if (!(widthPx >= MIN_CELL_PX && widthPx <= MAX_CELL_PX && heightPx >= MIN_CELL_PX && heightPx <= MAX_CELL_PX)) return undefined;
	return { widthPx, heightPx };
}

/**
 * Kitty scales the PNG into an explicit box of terminal cells. Keep the drawing grid
 * independent of the font size, using only the cell aspect ratio. A square or tiny
 * placeholder (notably 1x1) gives no useful font metrics, so use a normal 1:2 cell.
 */
export function ompDrawingCell(cell: { w: number; h: number } | undefined): CellSize {
	const aspect = cell && cell.h > 1 ? cell.w / cell.h : 0;
	const widthPx = aspect >= 1 / 3 && aspect <= 2 / 3 ? Math.round(REFERENCE_CELL_HEIGHT * aspect) : REFERENCE_CELL_HEIGHT / 2;
	return { widthPx, heightPx: REFERENCE_CELL_HEIGHT };
}

export type CharacterLayout = {
	cellW: number;
	cellH: number;
	/** Screen pixels per grid pixel: 1 on an 18 px tall cell, more on taller cells. */
	scale: number;
	/** Blank lines above the editor that the character stands in. */
	skyRows: number;
	/** The image covers the sky rows and the editor's top border row, the character's feet reach into the border row. */
	imageRows: number;
	imageHeight: number;
	/** Pixels the feet reach below the sky rows, into the border row. */
	footOverlap: number;
};

export function characterLayout(cell: CellSize): CharacterLayout {
	// Clamped as well, so the layout stays small even for a caller that skipped `validCellSize`.
	const clamp = (px: number) => (Number.isFinite(px) ? Math.min(MAX_CELL_PX, Math.max(1, Math.round(px))) : REFERENCE_CELL_HEIGHT);
	const cellW = clamp(cell.widthPx);
	const cellH = clamp(cell.heightPx);
	const scale = Math.max(1, Math.round(cellH / REFERENCE_CELL_HEIGHT));
	const footOverlap = Math.floor(cellH / 2);
	const skyRows = Math.max(1, Math.ceil((DOT_GRID * scale - footOverlap) / cellH));
	return { cellW, cellH, scale, skyRows, imageRows: skyRows + 1, imageHeight: (skyRows + 1) * cellH, footOverlap };
}

export type Placement = {
	/** First screen column of the image, and how many columns it spans. */
	col: number;
	cols: number;
	imageWidth: number;
	/** Sprite position inside the image, in pixels. */
	x: number;
	y: number;
};

/**
 * Centres the sprite over the cursor cell and keeps it inside the screen. `lift` raises it from the ground.
 * Returns undefined when the sprite is wider than the screen.
 */
export function placeSprite(
	layout: CharacterLayout,
	sprite: Sprite,
	lift: number,
	cursorCol: number,
	cursorWidth: number,
	screenCols: number,
): Placement | undefined {
	const { cellW, cellH } = layout;
	const maxX = screenCols * cellW - sprite.width;
	if (maxX < 0) return undefined;
	const wanted = Math.round((cursorCol + cursorWidth / 2) * cellW - sprite.width / 2);
	const left = Math.min(Math.max(wanted, 0), maxX);
	const col = Math.floor(left / cellW);
	const cols = Math.ceil((left + sprite.width) / cellW) - col;
	const ground = layout.skyRows * cellH + layout.footOverlap;
	const top = Math.min(Math.max(Math.round(ground - sprite.height - lift), 0), layout.imageHeight - sprite.height);
	return { col, cols, imageWidth: cols * cellW, x: left - col * cellW, y: top };
}
