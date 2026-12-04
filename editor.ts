import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	type TuiMouseEvent,
	allocateImageId,
	compositeTuiLine,
	deleteKittyImage,
	getCapabilities,
	getCellDimensions,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { CharacterController } from "./character-controller.ts";
import { KITTY_Z, encodePng, kittyImageSequence } from "./kitty.ts";
import { type CharacterLayout, characterLayout, placeSprite } from "./layout.ts";
import { SHAKE_MARGIN, shakeInnerWidth, shakeRows, shakeSequence } from "./shake.ts";
import { paste } from "./sprite.ts";

// Blank row above the editor so particles have somewhere to fly into. With a character showing, the blank space
// grows to the character's height.
const SKY_ROWS = 1;
// Encoded character images kept per editor (poses times positions).
const CHARACTER_CACHE_SIZE = 64;
const FRAME_MS = 33;
const MAX_PARTICLES = 80;
// Frames the timer may run with no render before bursts still waiting for one are dropped.
const MAX_FRAMES_WITHOUT_RENDER = 6;
const PARTICLES_PER_KEY = 6;
const GRAVITY = 0.09;
const GLYPHS = ["*", "+", "•", "·", "x", "o"];
// Dots are 3..6 px wide for an 18 px tall cell (scaled for other cell sizes); the largest sets the image margin.
const DOT_MIN_PX = 3;
const DOT_MAX_PX = 6;
// Dots start on the top edge of the cursor cell so they are visible right away (the cursor cell itself is never painted).
const DOT_SPAWN_LIFT = 0.45;

type Particle = { x: number; y: number; vx: number; vy: number; life: number; maxLife: number; glyph: string; size: number; rgb: [number, number, number] };

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
	const f = (n: number) => {
		const k = (n + h / 60) % 6;
		return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
	};
	return [f(5), f(3), f(1)];
}

// Particles may cover blank cells and the editor border, but never typed text.
function isFreeCell(line: string, col: number): boolean {
	const cell = stripTerminalSequences(sliceByColumn(line, col, 1));
	// Slicing at the right half of a two-column character (Hangul, CJK, emoji) returns "", but the cell is taken.
	if (cell === "") return col >= visibleWidth(line);
	if (cell === " ") return true;
	const code = cell.codePointAt(0)!;
	return code >= 0x2500 && code <= 0x257f;
}

// ---- Kitty pixel path ----

function useKitty(): boolean {
	const forced = process.env.PI_POWERMODE_RENDER;
	if (forced === "char") return false;
	if (forced === "kitty") return true;
	if (process.env.TMUX) return false;
	try {
		return getCapabilities().images === "kitty";
	} catch {
		return false;
	}
}

/** Every editor that has not been stopped, so they can be stopped on reload and shutdown. */
export const live = new Set<PowerEditor>();

export class PowerEditor extends CustomEditor {
	private particles: Particle[] = [];
	private timer?: ReturnType<typeof setInterval>;
	// Cursor cell in the last rendered frame, in frame coordinates (row 0 is the first sky row).
	private cursorRow = -1;
	private cursorCol = -1;
	// Columns the cursor character covers: 2 on a two-column character.
	private cursorWidth = 1;
	// Keystrokes whose particles spawn on the next render, once the new cursor position is known.
	private pendingBursts = 0;
	// Timer frames since the last render. A timer that keeps running without renders belongs to an editor that is
	// no longer on screen.
	private framesWithoutRender = 0;
	// One image id for the whole effect: every frame re-sends the image under this id.
	private imageId = allocateImageId();
	private imageShown = false;
	// The character has its own image id, so particles and character never replace each other.
	private characterImageId = allocateImageId();
	private characterShown = false;
	private characterImages = new Map<string, string>();
	private characterGeneration = -1;
	// Blank lines above the editor in the last render (SKY_ROWS, or the character's height).
	private skyRows = SKY_ROWS;
	// Shake: border offsets still to show (one per frame) and the offset of the current frame.
	private shakeQueue: number[] = [];
	private shakeOffset = 0;

	/** `isShakeOn` is read on every render, so `/powermode shake on|off` takes effect without a new editor. */
	private readonly isShakeOn: () => boolean;
	private readonly controller: CharacterController | undefined;

	constructor(tui: any, theme: any, keybindings: any, isShakeOn: () => boolean = () => false, controller?: CharacterController) {
		super(tui, theme, keybindings);
		this.isShakeOn = isShakeOn;
		this.controller = controller;
		live.add(this);
	}

	handleInput(data: string): void {
		const before = this.getText();
		super.handleInput(data);
		if (this.getText() === before) return;
		this.burst();
		if (this.focused) this.controller?.typed();
	}

	private burst(): void {
		// An editor that was replaced (for example by /powermode off while pi is busy) must not start an animation
		// nobody renders.
		if (!this.focused) return;
		this.pendingBursts = Math.min(this.pendingBursts + 1, 3);
		if (this.isShakeOn()) {
			this.shakeQueue = shakeSequence(Math.random() < 0.5 ? 1 : -1);
			this.shakeOffset = this.shakeQueue.shift() ?? 0;
		}
		this.start();
	}

	private spawn(): void {
		for (; this.pendingBursts > 0; this.pendingBursts--) {
			const hue = Math.random() * 360;
			for (let i = 0; i < PARTICLES_PER_KEY; i++) {
				const maxLife = 10 + Math.floor(Math.random() * 10);
				this.particles.push({
					x: this.cursorCol,
					y: this.cursorRow,
					vx: (Math.random() - 0.5) * 1.6,
					vy: -0.35 - Math.random() * 0.6,
					life: maxLife,
					maxLife,
					glyph: GLYPHS[Math.floor(Math.random() * GLYPHS.length)]!,
					size: DOT_MIN_PX + Math.floor(Math.random() * (DOT_MAX_PX - DOT_MIN_PX + 1)),
					rgb: hsvToRgb((hue + Math.random() * 60) % 360, 0.75, 1),
				});
			}
		}
		if (this.particles.length > MAX_PARTICLES) this.particles.splice(0, this.particles.length - MAX_PARTICLES);
	}

	private start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.tick(), FRAME_MS);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.particles = [];
		this.pendingBursts = 0;
		this.shakeQueue = [];
		this.shakeOffset = 0;
		live.delete(this);
		this.clearImage();
	}

	// Remove the dots from the screen right away. The renderer also deletes the image once its line changes.
	private clearImage(): void {
		if (!this.imageShown && !this.characterShown) return;
		const sequence = (this.imageShown ? deleteKittyImage(this.imageId) : "") + (this.characterShown ? deleteKittyImage(this.characterImageId) : "");
		this.imageShown = false;
		this.characterShown = false;
		this.writeTerminal(sequence);
	}

	private deleteDots(): void {
		if (!this.imageShown) return;
		this.imageShown = false;
		this.writeTerminal(deleteKittyImage(this.imageId));
	}

	private writeTerminal(sequence: string): void {
		try {
			(this.tui as any).terminal.write(sequence);
		} catch {
			process.stdout.write(sequence);
		}
	}

	private tick(): void {
		if (++this.framesWithoutRender > MAX_FRAMES_WITHOUT_RENDER) {
			this.pendingBursts = 0;
			// While the character shares the line, pi does not track the dots image, so the renderer cannot delete it
			// when something else (a selector) replaces the editor. Delete it here.
			this.deleteDots();
		}
		for (const p of this.particles) {
			p.x += p.vx;
			p.y += p.vy;
			p.vy += GRAVITY;
			p.life--;
		}
		this.particles = this.particles.filter((p) => p.life > 0);
		this.shakeOffset = this.shakeQueue.shift() ?? 0;
		if (this.particles.length === 0 && this.pendingBursts === 0 && this.shakeQueue.length === 0) {
			if (this.timer) clearInterval(this.timer);
			this.timer = undefined;
		}
		this.tui.requestRender();
	}

	private isCursorCell(row: number, col: number): boolean {
		return row === this.cursorRow && col >= this.cursorCol && col < this.cursorCol + this.cursorWidth;
	}

	private drawGlyphs(frame: string[], width: number): void {
		for (const p of this.particles) {
			const row = Math.round(p.y);
			const col = Math.round(p.x);
			if (row < 0 || row >= frame.length || col < 0 || col >= width) continue;
			if (this.isCursorCell(row, col)) continue;
			if (!isFreeCell(frame[row]!, col)) continue;
			const fade = 0.35 + 0.65 * (p.life / p.maxLife);
			const [r, g, b] = p.rgb.map((c) => Math.round(c * fade));
			frame[row] = compositeTuiLine(frame[row]!, `\x1b[38;2;${r};${g};${b}m${p.glyph}\x1b[39m`, col, 1, width);
		}
	}

	// Draws particles as pixel dots in one transparent PNG that hangs from the sky row and covers
	// only the bounding box of the dots, so the PNG stays small. The cursor cell is never painted.
	// With z < 0 the terminal draws typed text over the dots; otherwise text cells are masked too.
	private drawDots(frame: string[], width: number): { col: number; sequence: string } | undefined {
		const dims = getCellDimensions();
		const cw = Math.max(1, Math.round(dims.widthPx));
		const ch = Math.max(1, Math.round(dims.heightPx));
		// Dot sizes are written for an 18 px tall cell; scale them for HiDPI cells.
		const unit = ch / 18;
		const margin = DOT_MAX_PX * unit;
		type Dot = { cx: number; cy: number; size: number; rgb: [number, number, number]; a: number };
		const dots: Dot[] = [];
		const blocked = new Map<number, boolean>();
		const isBlocked = (row: number, col: number): boolean => {
			if (this.isCursorCell(row, col)) return true;
			if (KITTY_Z < 0) return false;
			const key = row * 100000 + col;
			let v = blocked.get(key);
			if (v === undefined) {
				v = !isFreeCell(frame[row]!, col);
				blocked.set(key, v);
			}
			return v;
		};
		let minCol = Infinity;
		let maxCol = -Infinity;
		let maxRow = -Infinity;
		for (const p of this.particles) {
			const cx = (p.x + 0.5) * cw;
			const cy = (p.y + 0.5 - DOT_SPAWN_LIFT) * ch;
			const col = Math.floor(cx / cw);
			const row = Math.floor(cy / ch);
			if (row < 0 || row >= frame.length || col < 0 || col >= width) continue;
			const [r, g, b] = p.rgb;
			dots.push({ cx, cy, size: Math.max(2, Math.round(p.size * unit)), rgb: [r, g, b], a: Math.round(255 * (0.35 + 0.65 * (p.life / p.maxLife))) });
			minCol = Math.min(minCol, Math.floor((cx - margin) / cw));
			maxCol = Math.max(maxCol, Math.floor((cx + margin) / cw));
			maxRow = Math.max(maxRow, Math.floor((cy + margin) / ch));
		}
		if (dots.length === 0) return undefined;
		const col0 = Math.max(0, minCol);
		const cols = Math.min(width - 1, maxCol) - col0 + 1;
		// The image must not cover blank lines: the renderer would treat them as reserved image rows.
		let rows = Math.min(frame.length - 1, maxRow) + 1;
		for (let r = Math.max(1, this.skyRows); r < rows; r++) {
			if (visibleWidth(frame[r]!) === 0) {
				rows = r;
				break;
			}
		}
		if (cols < 1 || rows < 1) return undefined;
		const w = cols * cw;
		const h = rows * ch;
		const rgba = new Uint8Array(w * h * 4);
		for (const d of dots) {
			const x0 = Math.round(d.cx - d.size / 2);
			const y0 = Math.round(d.cy - d.size / 2);
			for (let y = y0; y < y0 + d.size; y++) {
				for (let x = x0; x < x0 + d.size; x++) {
					const ix = x - col0 * cw;
					if (ix < 0 || ix >= w || y < 0 || y >= h) continue;
					if (isBlocked(Math.floor(y / ch), Math.floor(x / cw))) continue;
					// Round the corners of the larger dots.
					if (d.size >= 3 && (x === x0 || x === x0 + d.size - 1) && (y === y0 || y === y0 + d.size - 1)) continue;
					const o = (y * w + ix) * 4;
					rgba[o] = d.rgb[0];
					rgba[o + 1] = d.rgb[1];
					rgba[o + 2] = d.rgb[2];
					rgba[o + 3] = Math.max(rgba[o + 3]!, d.a);
				}
			}
		}
		return { col: col0, sequence: kittyImageSequence(encodePng(w, h, rgba), this.imageId, cols, rows) };
	}

	// The character: one transparent PNG that covers the blank lines and the editor's top border row. It stands on
	// the border line, centred over the cursor cell and kept inside the screen. The PNG is cached per pose and
	// position because it only changes when the pose or the cursor moves.
	private drawCharacter(layout: CharacterLayout, width: number): { col: number; sequence: string } | undefined {
		const controller = this.controller!;
		const character = controller.character!;
		const pose = controller.peek((this.tui as any).mode === "fullscreen");
		const { sprite, lift } = character.render(pose, layout.scale);
		// Without a cursor yet (not focused), stand over the first text column.
		const cursorCol = this.cursorRow >= 0 ? this.cursorCol : 1;
		const placed = placeSprite(layout, sprite, lift, cursorCol, this.cursorWidth, width);
		if (!placed) {
			controller.hidden();
			return undefined;
		}
		// Only a character that was really placed keeps the animation timer running.
		controller.shown(pose, () => this.tui.requestRender());
		if (this.characterGeneration !== controller.generation) {
			this.characterImages.clear();
			this.characterGeneration = controller.generation;
		}
		const key = [pose.state, pose.frame, layout.scale, layout.cellW, layout.cellH, sprite.width, sprite.height, placed.cols, placed.x, placed.y].join(":");
		let sequence = this.characterImages.get(key);
		if (sequence === undefined) {
			const rgba = paste(placed.imageWidth, layout.imageHeight, sprite, placed.x, placed.y);
			sequence = kittyImageSequence(encodePng(placed.imageWidth, layout.imageHeight, rgba), this.characterImageId, placed.cols, layout.imageRows);
			if (this.characterImages.size >= CHARACTER_CACHE_SIZE) this.characterImages.delete(this.characterImages.keys().next().value!);
			this.characterImages.set(key, sequence);
		}
		return { col: placed.col, sequence };
	}

	// Both images hang from the first blank line. pi tracks only the first image of a line, so the character comes
	// first (its rows decide the reserved lines) and the second image deletes itself before it is sent again.
	private placeImages(frame: string[], character: { col: number; sequence: string } | undefined, dots: { col: number; sequence: string } | undefined): void {
		const column = (col: number) => `\x1b[${col + 1}G`;
		let line = "";
		if (character) line += column(character.col) + character.sequence;
		if (dots) line += character ? deleteKittyImage(this.imageId) + column(dots.col) + dots.sequence : " ".repeat(dots.col) + dots.sequence;
		else if (this.imageShown && character) line += deleteKittyImage(this.imageId);
		if (!character && this.characterShown) line += deleteKittyImage(this.characterImageId);
		this.imageShown = dots !== undefined;
		this.characterShown = character !== undefined;
		if (line) frame[0] = line;
	}

	// The editor's own rows. With shake on it is drawn narrower and only the top and bottom border rows get the
	// shake offset, so the rows with text stay in place and the cursor column stays valid for the particles.
	private renderEditor(width: number): string[] {
		if (!this.isShakeOn() || shakeInnerWidth(width) === width) return super.render(width);
		const rows = super.render(shakeInnerWidth(width));
		const visible = (this as any).renderedVisibleLineCount;
		let bottom = typeof visible === "number" ? 1 + visible : -1;
		if (bottom < 1 || bottom >= rows.length) {
			bottom = rows.length - 1;
			while (bottom > 0 && !stripTerminalSequences(rows[bottom]!).startsWith("─")) bottom--;
		}
		return shakeRows(rows, new Set([0, bottom]), this.shakeOffset);
	}

	// Mouse coordinates arrive relative to this component, which has the blank lines above the editor and, while
	// shake is on, a left margin and a narrower editor. The editor expects its own coordinates.
	handleMouse(event: TuiMouseEvent) {
		const shifted: TuiMouseEvent = { ...event, y: event.y - this.skyRows, height: Math.max(0, event.height - this.skyRows) };
		if (this.isShakeOn() && shakeInnerWidth(event.width) !== event.width) {
			shifted.x = event.x - SHAKE_MARGIN;
			shifted.width = event.width - 2 * SHAKE_MARGIN;
		}
		return super.handleMouse(shifted);
	}

	render(width: number): string[] {
		this.framesWithoutRender = 0;
		const kitty = useKitty();
		const layout = this.controller?.character && kitty ? characterLayout(getCellDimensions()) : undefined;
		if (!layout) this.controller?.hidden();
		this.skyRows = layout?.skyRows ?? SKY_ROWS;
		const frame = [...Array.from({ length: this.skyRows }, () => ""), ...this.renderEditor(width)];

		this.cursorRow = -1;
		for (let row = this.skyRows; row < frame.length; row++) {
			const idx = frame[row]!.indexOf(CURSOR_MARKER);
			if (idx >= 0) {
				this.cursorRow = row;
				this.cursorCol = visibleWidth(frame[row]!.slice(0, idx));
				this.cursorWidth = Math.max(1, visibleWidth(stripTerminalSequences(sliceByColumn(frame[row]!, this.cursorCol, 1))));
				break;
			}
		}

		if (this.cursorRow >= 0) this.spawn();
		else this.pendingBursts = 0;

		let dots: { col: number; sequence: string } | undefined;
		if (kitty) dots = this.drawDots(frame, width);
		else this.drawGlyphs(frame, width);
		this.placeImages(frame, layout ? this.drawCharacter(layout, width) : undefined, dots);
		return frame;
	}
}
