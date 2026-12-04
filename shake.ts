// Shake: while typing, the editor's top and bottom border rows slide sideways. The editor is rendered
// SHAKE_MARGIN columns narrower on each side and every row gets a left margin; only the two border rows
// add the shake offset to it, so the rows with typed text never move.

export const SHAKE_MARGIN = 2;
/** Border offsets in columns, one per frame: at most SHAKE_MARGIN cells, four frames. */
export const SHAKE_PATTERN = [2, -2, 1, -1];
/** Below this width the editor is not narrowed. */
export const SHAKE_MIN_WIDTH = 12;

export function shakeSequence(sign: 1 | -1 = 1): number[] {
	return SHAKE_PATTERN.map((offset) => offset * sign);
}

/** Width to give the editor while shake is on. */
export function shakeInnerWidth(width: number): number {
	return width >= SHAKE_MIN_WIDTH ? width - 2 * SHAKE_MARGIN : width;
}

/**
 * Add the left margin to the rows rendered at `shakeInnerWidth(width)`. Rows listed in `borderRows` also get
 * `offset` columns (negative moves left). Rows keep their own width, so none exceeds the outer width.
 */
export function shakeRows(rows: string[], borderRows: ReadonlySet<number>, offset: number): string[] {
	return rows.map((row, i) => " ".repeat(Math.max(0, SHAKE_MARGIN + (borderRows.has(i) ? offset : 0))) + row);
}
