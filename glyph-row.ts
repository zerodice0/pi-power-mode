import type { DotCursor } from "./dots.ts";
import { coloredGlyph, type Particle } from "./particles.ts";

type Split = (text: string) => Iterable<{ text: string; width: number }>;
type Cell = { col: number; start: number; end: number; free: boolean; before: string; after: string };
type Row = { cells: Cell[]; before: string; after: string };
type PendingRow = { indices: Uint32Array; first: number; last: number };
const NON_SIMPLE = /[^\x20-\x7e\u2500-\u257f]/;
const RESET = "\x1b[0m";
const UNLINK = "\x1b]8;;\x07";
const ROW_CACHE_SIZE = 64;

/** End of a CSI, OSC or APC, with escapes kept intact when copying the original row. */
function escapeEnd(line: string, start: number): number {
	const kind = line.charCodeAt(start + 1);
	if (kind === 0x5b) {
		for (let i = start + 2; i < line.length; i++) {
			const c = line.charCodeAt(i);
			if (c >= 0x40 && c <= 0x7e) return i + 1;
		}
	} else if (kind === 0x5d || kind === 0x5f) {
		for (let i = start + 2; i < line.length; i++) {
			if (line.charCodeAt(i) === 0x07) return i + 1;
			if (line.charCodeAt(i) === 0x1b && line[i + 1] === "\\") return i + 2;
		}
	}
	return start;
}

function applySgr(style: string, params: string): string {
	if (!params.includes(";")) return Number(params) === 0 ? "" : style + `\x1b[${params}m`;
	const fields = params.split(";");
	let from = 0;
	for (let i = 0; i < fields.length; i++) {
		const code = Number(fields[i]);
		if (code === 0) {
			style = "";
			from = i + 1;
		} else if (code === 38 || code === 48 || code === 58) {
			// Semicolon-form colors consume their mode and RGB/index fields; zero is a color there.
			const mode = Number(fields[i + 1]);
			if (mode === 2) i += 4;
			else if (mode === 5) i += 2;
		}
	}
	return from === fields.length ? style : style + `\x1b[${from ? fields.slice(from).join(";") : params}m`;
}

/** One parser and a bounded row cache per host/editor. Particle ticks usually use the same source rows. */
export class GlyphRows {
	private readonly parsed = new Map<string, Row | false>();
	private readonly pending: PendingRow[] = [];
	private readonly touched: number[] = [];
	private readonly split: Split;
	private readonly borders: "all" | "horizontal";

	constructor(split: Split, borders: "all" | "horizontal") {
		this.split = split;
		this.borders = borders;
	}

	private parse(line: string): Row | false {
		const cached = this.parsed.get(line);
		if (cached !== undefined) return cached;
		const row = this.read(line);
		if (this.parsed.size >= ROW_CACHE_SIZE) this.parsed.delete(this.parsed.keys().next().value!);
		this.parsed.set(line, row);
		return row;
	}

	private read(line: string): Row | false {
		const cells: Cell[] = [];
		let sgr = "", link = "", before = "", after = "";
		const add = (start: number, end: number, width: number) => {
			if (width === 0) {
				// A mark following a style sequence still belongs to the preceding cell.
				if (cells.length) cells[cells.length - 1]!.free = false;
				return;
			}
			const code = line.charCodeAt(start);
			const free = end === start + 1 && width === 1 && (code === 0x20 || code === 0x2500
				|| (this.borders === "all" && code > 0x2500 && code <= 0x257f));
			const cell = { col: cells.length, start, end, free, before, after };
			for (let i = 0; i < width; i++) cells.push(cell);
		};
		for (let start = 0; start < line.length;) {
			let end = line.indexOf("\x1b", start);
			if (end === start) {
				end = escapeEnd(line, start);
				if (end === start) return false;
				if (line.startsWith("\x1b]66;", start) || line.startsWith("\x1b_G", start)
					|| line.startsWith("\x1b]1337;File=", start)) return false;
				if (line[start + 1] === "[" && line[end - 1] === "m") sgr = applySgr(sgr, line.slice(start + 2, end - 1));
				else if (line.startsWith("\x1b]8;", start)) {
					const url = line.indexOf(";", start + 4) + 1;
					link = url > 0 && url < end - (line[end - 1] === "\x07" ? 1 : 2) ? line.slice(start, end) : "";
				}
				before = (sgr ? RESET : "") + (link ? UNLINK : "");
				after = sgr + link;
			} else {
				if (end < 0) end = line.length;
				const text = line.slice(start, end);
				if (!NON_SIMPLE.test(text)) {
					for (let i = start; i < end; i++) add(i, i + 1, 1);
				} else {
					let pos = start;
					for (const part of this.split(text)) {
						const next = pos + part.text.length;
						add(pos, next, part.width);
						pos = next;
					}
				}
			}
			start = end;
		}
		return { cells, before, after };
	}

	draw(rows: string[], width: number, bottom: number, cursor: DotCursor, particles: readonly Particle[]): void {
		if (!particles.length) return;
		const { pending, touched } = this;
		const cursorEnd = cursor.col + cursor.width;
		let count = 0;
		for (let i = 0; i < particles.length; i++) {
			const p = particles[i]!;
			const y = Math.round(p.y);
			if (y < 0 || y > bottom) continue;
			const x = Math.round(p.x);
			if (x < 0 || x >= width || (y === cursor.row && x >= cursor.col && x < cursorEnd)) continue;
			const work = (pending[y] ??= { indices: new Uint32Array(width), first: 0, last: -1 });
			if (work.last < 0) {
				touched[count++] = y;
				if (work.indices.length < width) work.indices = new Uint32Array(width);
				work.first = work.last = x;
			} else {
				if (x < work.first) work.first = x;
				if (x > work.last) work.last = x;
			}
			// Zero denotes an empty slot. An index keeps the last particle without storing references.
			work.indices[x] = i + 1;
		}
		for (let i = 0; i < count; i++) {
			const y = touched[i]!, line = rows[y]!, work = pending[y]!;
			const row = this.parse(line);
			if (row) rows[y] = this.compose(line, row, work, width, particles);
			else work.indices.fill(0, work.first, work.last + 1);
			work.last = -1;
		}
	}

	private compose(line: string, row: Row, work: PendingRow, width: number, particles: readonly Particle[]): string {
		let out = "", from = 0, col = row.cells.length;
		const { indices } = work;
		for (let x = work.first; x <= work.last; x++) {
			const index = indices[x]!;
			if (!index) continue;
			indices[x] = 0;
			const p = particles[index - 1]!;
			const cell = row.cells[x];
			if (cell) {
				if (!cell.free) continue;
				out += line.slice(from, cell.start) + cell.before + coloredGlyph(p) + cell.after;
				from = cell.end;
			} else {
				out += line.slice(from) + " ".repeat(x - col) + row.before + coloredGlyph(p) + row.after;
				from = line.length;
				col = x + 1;
			}
		}
		// pi leaves untouched rows alone; omp already pads its affected block rows.
		if (!out && this.borders === "all") return line;
		const clipped = row.cells[width];
		if (clipped) {
			out += line.slice(from, clipped.start) + (clipped.col < width ? " " : "");
			// Drop only overflowing text, not the cursor marker or the trailing style resets.
			for (let start = line.indexOf("\x1b", clipped.start); start >= 0;) {
				const end = escapeEnd(line, start);
				out += line.slice(start, end);
				start = line.indexOf("\x1b", end);
			}
			return out;
		}
		return out + line.slice(from) + " ".repeat(width - col);
	}
}
