import { DOT_GRID } from "./character.ts";
import type { Sprite } from "./sprite.ts";

export type CellSize = { widthPx: number; heightPx: number };

/** Dot sizes elsewhere are written for an 18 px tall cell. */
const REFERENCE_CELL_HEIGHT = 18;

export type CharacterLayout = {
	cellW: number;
	cellH: number;
	/** Screen pixels per grid pixel: 2 on a normal cell (the 24 px grid becomes 48 px), more on HiDPI cells. */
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
	const cellW = Math.max(1, Math.round(cell.widthPx));
	const cellH = Math.max(1, Math.round(cell.heightPx));
	const scale = 2 * Math.max(1, Math.round(cellH / REFERENCE_CELL_HEIGHT));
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
