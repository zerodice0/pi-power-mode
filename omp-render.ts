import { randomInt } from "node:crypto";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { signal } from "@oh-my-pi/pi-tui";
import { detectTerminal } from "@oh-my-pi/pi-tui/driver/caps/detect";
import { type Block, type Painter, defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { pieces, sliceCells } from "@oh-my-pi/pi-tui/text/width";
import type { CharacterController } from "./character-controller.ts";
import { CharacterImages } from "./character-image.ts";
import type { PowerModeConfig } from "./config.ts";
import { drawDotImage, type DotCursor } from "./dots.ts";
import { GlyphRows } from "./glyph-row.ts";
import { kittyImageSequence } from "./kitty.ts";
import { characterLayout, ompDrawingCell, placeSprite } from "./layout.ts";
import { advance, burst, frameMs, type Particle } from "./particles.ts";
import { SHAKE_MARGIN, shakeInnerWidth, shakeSequence } from "./shake.ts";

function useKitty(): boolean {
	const env = process.env;
	if (env.OMP_POWERMODE_RENDER === "char" || env.TMUX) return false;
	if (env.OMP_POWERMODE_RENDER === "kitty") return true;
	// omp disables its inline image store under Herdr. The desktop pane supports direct Kitty APCs.
	if ((env.TERM_PROGRAM === "herdr" || env.HERDR_ENV === "1" || env.HERDR_PANE_ID) && !env.PI_FORCE_IMAGE_PROTOCOL) return true;
	return detectTerminal(env, { platform: process.platform }).capabilities.images === "kitty";
}

// One stable id per layer. Keep the character on a different diff row from the changing dots.
class Layer {
	readonly id = randomInt(0x1000000, 0x7fffffff);
	private readonly deletion = `\x1b_Ga=d,d=I,i=${this.id},q=2;\x1b\\`;
	private placed = false;

	place(sequence: string, col: number) {
		this.placed = true;
		return `${this.deletion}\x1b[${col + 1}G${sequence}`;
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
	const characterImages = new CharacterImages(character.id);
	const glyphRows = new GlyphRows(pieces, "horizontal");
	const revision = signal(0);
	const repaint = () => revision.update(n => n + 1);
	const particles: Particle[] = [];
	const interval = frameMs();
	let timer: NodeJS.Timeout | undefined;
	let previous: string | undefined;
	let offsets: number[] = [];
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
				const sequence = characterImages.get(controller.generation, pose, layout, sprite, placed);
				spriteSequence = character.place(sequence, placed.col);
			}
		}
		if (!spriteSequence) controller.hidden();
		const image = size && particles.length ? drawDotImage(particles, size.widthPx, size.heightPx, width, bottom + 1, cursor) : undefined;
		rows[0] = image ? dots.place(kittyImageSequence(image.png, dots.id, image.cols, image.rows), image.col) : dots.clear();
		if (spriteSequence) rows[1] = spriteSequence;
		else rows[0] += character.clear();
		if (!size && particles.length) glyphRows.draw(rows, width, bottom, cursor, particles);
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
