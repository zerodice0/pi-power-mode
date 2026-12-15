import { randomInt } from "node:crypto";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { signal } from "@oh-my-pi/pi-tui";
import { detectTerminal } from "@oh-my-pi/pi-tui/driver/caps/detect";
import { type Block, type Painter, defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { pieces, sliceCells } from "@oh-my-pi/pi-tui/text/width";
import type { CharacterController } from "./character-controller.ts";
import type { PowerModeConfig } from "./config.ts";
import { drawDotImage, type DotCursor } from "./dots.ts";
import { encodePng, encodePngScanlines, kittyImageSequence } from "./kitty.ts";
import { characterLayout, ompDrawingCell, placeSprite } from "./layout.ts";
import { advance, burst, coloredGlyph, frameMs, type Particle } from "./particles.ts";
import { SHAKE_MARGIN, shakeInnerWidth, shakeSequence } from "./shake.ts";
import { paste } from "./sprite.ts";

function useKitty(): boolean {
	const env = process.env;
	if (env.OMP_POWERMODE_RENDER === "char" || env.TMUX) return false;
	if (env.OMP_POWERMODE_RENDER === "kitty") return true;
	// omp disables its inline image store under Herdr. The desktop pane supports direct Kitty APCs.
	if ((env.TERM_PROGRAM === "herdr" || env.HERDR_ENV === "1" || env.HERDR_PANE_ID) && !env.PI_FORCE_IMAGE_PROTOCOL) return true;
	return detectTerminal(env, { platform: process.platform }).capabilities.images === "kitty";
}

// Edit only whole, unoccupied cells. Never splice an ANSI sequence or half a wide grapheme.
function drawGlyphs(rows: string[], width: number, bottom: number, cursor: DotCursor, particles: readonly Particle[]) {
	const byRow = new Map<number, Map<number, Particle>>();
	for (const p of particles) {
		const y = Math.round(p.y), x = Math.round(p.x);
		if (y < 0 || y > bottom || x < 0 || x >= width) continue;
		if (y === cursor.row && x >= cursor.col && x < cursor.col + cursor.width) continue;
		let cells = byRow.get(y);
		if (!cells) byRow.set(y, cells = new Map());
		cells.set(x, p);
	}
	for (const [y, cells] of byRow) {
		let col = 0, line = "";
		for (const part of pieces(rows[y]!)) {
			const p = part.width === 1 && (part.text === " " || part.text === "─") && cells.get(col);
			line += p ? coloredGlyph(p) : part.text;
			col += part.width;
		}
		for (; col < width; col++) {
			const p = cells.get(col);
			line += p ? coloredGlyph(p) : " ";
		}
		rows[y] = line;
	}
}

// One stable id per layer. Keep the character on a different diff row from the changing dots.
class Layer {
	readonly id = randomInt(0x1000000, 0x7fffffff);
	private readonly deletion = `\x1b_Ga=d,d=I,i=${this.id},q=2;\x1b\\`;
	private placed = false;

	place(png: Buffer, col: number, cols: number, rows: number) {
		this.placed = true;
		return `${this.deletion}\x1b[${col + 1}G${kittyImageSequence(png, this.id, cols, rows)}`;
	}

	clear() {
		if (!this.placed) return "";
		this.placed = false;
		return this.deletion;
	}
}

export function attachEffects(
	controller: CharacterController, config: PowerModeConfig, composer: NonNullable<ExtensionContext["ui"]["composer"]>,
) {
	const pixels = useKitty();
	const character = new Layer(), dots = new Layer();
	const revision = signal(0);
	const repaint = () => revision.update(n => n + 1);
	const particles: Particle[] = [];
	const interval = frameMs();
	let timer: NodeJS.Timeout | undefined;
	let previous: string | undefined;
	let offsets: number[] = [];
	let cached: { key: string; sequence: string } | undefined;
	let active = true;

	function pause() {
		clearInterval(timer);
		timer = undefined;
		particles.length = offsets.length = 0;
		controller.hidden();
	}

	function changed(cursor: DotCursor) {
		controller.hidden(); // This paint already includes the new pose.
		controller.typed();
		burst(particles, cursor.col, cursor.row);
		if (config.shake) offsets = shakeSequence(Math.random() < 0.5 ? 1 : -1);
		if (timer) return;
		timer = setInterval(() => {
			advance(particles, interval);
			offsets.shift();
			if (!particles.length) {
				clearInterval(timer);
				timer = undefined;
			}
			repaint();
		}, interval);
	}

	function decorate(block: Block, text: string, width: number, cell: { w: number; h: number } | undefined, reduced: boolean, ruled: boolean): Block {
		revision();
		const edited = previous !== undefined && previous !== text;
		previous = text;
		const size = pixels ? ompDrawingCell(cell) : undefined;
		const layout = size && controller.character ? characterLayout(size) : undefined;
		// omp treats a cursor-up image as damage to every row it spans. Give dots their
		// own origin above the character so particle ticks don't retransmit its PNG.
		const sky = layout ? layout.skyRows + 1 : 1;
		const rows = [...Array<string>(sky).fill(""), ...block.rows];
		const bottom = rows.length - (block.covering ?? 0) - 1;
		const caret = block.cursor;
		if (!caret || caret.col >= width || caret.row + sky > bottom) {
			pause();
			cached = undefined;
			rows[0] = dots.clear() + character.clear();
			return { ...block, rows, cursor: caret && { ...caret, row: caret.row + sky } };
		}
		const cursor = { row: caret.row + sky, col: caret.col, width: sliceCells(block.rows[caret.row]!, caret.col, 1).width || 2 };
		if (reduced) pause();
		else if (edited) changed(cursor);
		if (config.shake && ruled && shakeInnerWidth(width) !== width) {
			const margin = " ".repeat(SHAKE_MARGIN + (offsets[0] ?? 0));
			for (const y of [sky, bottom]) rows[y] = margin + sliceCells(rows[y]!, 0, shakeInnerWidth(width)).text + "\x1b[0m";
		}
		let spriteSequence: string | undefined;
		if (layout && controller.character) {
			const pose = reduced ? { state: "idle" as const, frame: 0, nextChangeAt: undefined } : controller.peek(true);
			const { sprite, lift } = controller.character.render(pose, layout.scale);
			const placed = placeSprite(layout, sprite, lift, cursor.col, cursor.width, width);
			if (placed) {
				if (!reduced) controller.shown(pose, repaint);
				const key = [controller.generation, pose.state, pose.frame, layout.cellW, layout.cellH, placed.col, placed.x, placed.y, placed.cols].join(":");
				if (cached?.key !== key) {
					const rgba = paste(placed.imageWidth, layout.imageHeight, sprite, placed.x, placed.y);
					const png = encodePng(placed.imageWidth, layout.imageHeight, rgba);
					cached = { key, sequence: character.place(png, placed.col, placed.cols, layout.imageRows) };
				}
				spriteSequence = cached.sequence;
			}
		}
		if (!spriteSequence) {
			controller.hidden();
			cached = undefined;
		}
		const image = size && particles.length ? drawDotImage(particles, size.widthPx, size.heightPx, width, bottom + 1, cursor) : undefined;
		rows[0] = image ? dots.place(encodePngScanlines(image.width, image.height, image.scanlines), image.col, image.cols, image.rows) : dots.clear();
		if (spriteSequence) rows[1] = spriteSequence;
		else rows[0] += character.clear();
		if (!size && particles.length) drawGlyphs(rows, width, bottom, cursor, particles);
		return { ...block, rows, cursor: { row: cursor.row, col: cursor.col } };
	}

	// The public composer hooks don't expose the terminal caret. Keep omp's wrapping, IME,
	// selection and completion handling; decorate only the finished composer block.
	const hooks = [false, true].map(prefix => {
		const probe = { kind: "col", props: () => ({ role: prefix ? "omp.editor.shell" : "omp.editor" }) };
		const original = painterFor(probe);
		if (!original) throw new Error("Power Mode needs omp's terminal composer painter");
		const paint: Painter = (node, cx) => {
			const block = original(node, cx);
			if (!active) return block;
			const line = node.children().find(child => child.key() === "line");
			const field = line?.children().find(child => child.kind === "editor" || child.kind === "input");
			return field ? decorate(block, field.props().text ?? "", cx.width, cx.images?.cell(), cx.reduceMotion, node.props().term?.shape === "pi") : block;
		};
		return { probe, prefix, original, paint };
	});
	for (const hook of hooks) defineRolePainter("col", "omp.editor", hook.paint, { prefix: hook.prefix });
	// Registering a painter alone doesn't invalidate a previously cached field.
	const removeDecorator = composer.addDecorator(() => []);
	function detach() {
		active = false;
		removeDecorator();
		pause();
		for (const hook of hooks) {
			if (painterFor(hook.probe) === hook.paint) defineRolePainter("col", "omp.editor", hook.original, { prefix: hook.prefix });
		}
		repaint();
		const cleanup = character.clear() + dots.clear();
		if (cleanup) process.stdout.write(cleanup);
	}
	return { detach, repaint };
}
