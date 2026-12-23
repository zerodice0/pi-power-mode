import { randomInt } from "node:crypto";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { signal } from "@oh-my-pi/pi-tui";
import { detectTerminal } from "@oh-my-pi/pi-tui/driver/caps/detect";
import { activeTerminalDriver, type TerminalDriver } from "@oh-my-pi/pi-tui/driver/session";
import { type Block, type Node as PaintNode, type Painter, defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { pieces, sliceCells } from "@oh-my-pi/pi-tui/text/width";
import { CharacterClips } from "./character-clip.ts";
import type { CharacterController } from "./character-controller.ts";
import { CharacterImages } from "./character-image.ts";
import type { PowerModeConfig } from "./config.ts";
import { drawDotImage, type DotCursor } from "./dots.ts";
import { GlyphRows } from "./glyph-row.ts";
import { kittyImageSequence } from "./kitty.ts";
import { playbackFor } from "./kitty-play.ts";
import { characterLayout, ompDrawingCell, placeSprite } from "./layout.ts";
import { advance, burst, frameMs, type Particle } from "./particles.ts";
import { SHAKE_MARGIN, shakeInnerWidth, shakeSequence } from "./shake.ts";
import { StoredEffects } from "./stored-effects.ts";

// Pictures are drawn ahead in slices this long, with pauses between them for input and output.
const PREPARE_SLICE = 1;
const PREPARE_PAUSE = 8;
const NON_ASCII = /[^\x1b\x20-\x7e]/;
const STYLE = /\x1b\[[\d;:]*m/y;
const STYLED_INDENT = /^(?: *\x1b\[[\d;:]*m)+/;

class CaretWidth {
	private indent = "";
	private columns = 0;

	at(text: string, col: number): number {
		if (NON_ASCII.test(text)) return sliceCells(text, col, 1).width || 2;
		if (this.indent ? !text.startsWith(this.indent) : text.charCodeAt(0) === 27) {
			const indent = this.indent = STYLED_INDENT.exec(text)?.[0] ?? "";
			this.columns = 0;
			for (let i = 0; i < indent.length; i++) if (indent.charCodeAt(i) === 32) this.columns++;
		}
		// The styled margin usually stays identical while the contents change.
		const from = col >= this.columns ? this.indent.length : 0;
		let index = col + (from ? from - this.columns : 0);
		for (let escape = text.indexOf("\x1b", from); escape >= 0 && escape <= index; escape = text.indexOf("\x1b", STYLE.lastIndex)) {
			STYLE.lastIndex = escape;
			if (!STYLE.test(text)) return sliceCells(text, col, 1).width || 2;
			index += STYLE.lastIndex - escape;
		}
		return index < text.length ? 1 : 2;
	}
}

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
	const mode = pixels ? playbackFor(process.env) : "repaint";
	let driver: TerminalDriver | undefined;
	let restoreFrameHook: (() => void) | undefined;
	let unsubscribe: (() => void)[] = [];
	const write = (text: string) => { if (text) (driver ?? activeTerminalDriver())?.writeRaw(text); };
	const stored = mode === "repaint" ? undefined : new StoredEffects({
		mode, controller, interval, now: Date.now, write, repaint,
		deferOutput: callback => driver?.deferOutput(callback) ?? false,
		restoreParticles(restored) {
			for (const p of restored) particles.push(p);
			startTicks();
		},
		schedule: (callback, ms) => {
			const handle = setTimeout(callback, ms);
			return () => clearTimeout(handle);
		},
	});
	let timer: NodeJS.Timeout | undefined;
	let usingStored = false;
	let clips: CharacterClips | undefined;
	let clipsGeneration = -1;
	let generation = -1;
	let preparing: NodeJS.Timeout | undefined;
	let preparedGeneration = -1;
	let cellW: number | undefined, cellH: number | undefined;
	let metrics = ompDrawingCell(undefined), drawing = characterLayout(metrics);
	let blankSky = [""];
	const widths = new CaretWidth();
	let previous: string | undefined;
	let offsets: number[] = [];
	let active = true;

	function pause() {
		clearInterval(timer);
		timer = undefined;
		particles.length = offsets.length = 0;
		controller.hidden();
	}

	function characterClips(): CharacterClips | undefined {
		if (!controller.character) return undefined;
		if (!clips || clipsGeneration !== controller.generation) {
			clips = new CharacterClips(controller.character, drawing);
			clipsGeneration = controller.generation;
		}
		return clips;
	}

	/** Draws the pictures the next keys will need, so that no key or tick has to wait for them. */
	function prepare(cursor: DotCursor, width: number) {
		clearTimeout(preparing);
		preparedGeneration = controller.generation;
		const step = () => {
			const ready = characterClips();
			const fit = ready?.fit(cursor.col, cursor.width, width);
			return (fit && ready!.prepare(fit, mode === "animate")) || stored!.prepare(metrics.widthPx, metrics.heightPx);
		};
		const slice = () => {
			const end = performance.now() + PREPARE_SLICE;
			do if (!step()) return; while (performance.now() < end);
			schedule();
		};
		const schedule = () => {
			preparing = setTimeout(slice, PREPARE_PAUSE);
			preparing.unref();
		};
		schedule();
	}

	function bindDriver() {
		if (!stored || driver) return;
		driver = activeTerminalDriver();
		if (!driver) return;
		const images = driver.images;
		const original = images?.takeSequences;
		// Without these hooks (omp 19.7.0 has no deferOutput) the mode stays repaint.
		if (!images || typeof original !== "function" || typeof driver.deferOutput !== "function") return;
		const take: typeof original = (screen, rows) => {
			const sequences = original.call(images, screen, rows);
			const commands = stored.takeFrame(screen, rows);
			if (commands) sequences.commands += commands;
			return sequences;
		};
		images.takeSequences = take;
		restoreFrameHook = () => { if (images.takeSequences === take) images.takeSequences = original; };
		let cols = driver.columns, rows = driver.rows;
		const invalidate = () => {
			controller.hidden();
			usingStored = false;
			stored.invalidate();
		};
		unsubscribe = [
			driver.onReplay(invalidate),
			driver.onCapabilities(invalidate),
			driver.onResize((nextCols, nextRows) => {
				if (nextCols === cols && nextRows === rows) return;
				cols = nextCols;
				rows = nextRows;
				invalidate();
			}),
		];
	}

	function changed(cursor: DotCursor, now: number) {
		if (usingStored) stored!.typed(now);
		else {
			controller.hidden(); // This paint already includes the new pose.
			controller.typed();
			burst(particles, cursor.col, cursor.row);
		}
		if (config.shake) offsets = shakeSequence(Math.random() < 0.5 ? 1 : -1);
		startTicks();
	}

	function startTicks() {
		if (timer || (!particles.length && !offsets.length)) return;
		timer = setInterval(() => {
			advance(particles, interval);
			offsets.shift();
			if (!particles.length && !offsets.length) {
				clearInterval(timer);
				timer = undefined;
			}
			repaint();
		}, interval);
	}

	function dotRow(size: typeof metrics | undefined, width: number, bottom: number, cursor: DotCursor): string {
		const image = size && particles.length ? drawDotImage(particles, size.widthPx, size.heightPx, width, bottom + 1, cursor) : undefined;
		return image ? dots.place(kittyImageSequence(image.png, dots.id, image.cols, image.rows), image.col) : dots.clear();
	}

	function decorate(block: Block, text: string, width: number, cell: { w: number; h: number } | undefined, reduced: boolean, ruled: boolean): Block {
		revision();
		const edited = previous !== undefined && previous !== text;
		previous = text;
		if (pixels && (cell?.w !== cellW || cell?.h !== cellH)) {
			cellW = cell?.w;
			cellH = cell?.h;
			const next = ompDrawingCell(cell);
			if (next.widthPx !== metrics.widthPx || next.heightPx !== metrics.heightPx) {
				if (usingStored) {
					stored?.invalidate(false);
					usingStored = false;
				}
				metrics = next;
				drawing = characterLayout(next);
				clips = undefined;
				preparedGeneration = -1;
			}
		}
		const size = pixels ? metrics : undefined;
		const layout = size && controller.character ? drawing : undefined;
		// omp treats a cursor-up image as damage to every row it spans. Give dots their
		// own origin above the character so particle ticks don't retransmit its PNG.
		const sky = layout ? layout.skyRows + 1 : 1;
		if (blankSky.length !== sky) blankSky = Array<string>(sky).fill("");
		const rows = blankSky.concat(block.rows);
		const bottom = rows.length - (block.covering ?? 0) - 1;
		const caret = block.cursor;
		if (!caret || caret.col < 0 || caret.col >= width || caret.row < 0 || caret.row + sky > bottom) {
			controller.hidden();
			if (usingStored) stored?.invalidate(false);
			usingStored = false;
			rows[0] = dots.clear() + character.clear();
			return { rows, covering: block.covering, cursor: caret && { col: caret.col, row: caret.row + sky } };
		}
		bindDriver();
		const now = restoreFrameHook && !reduced ? Date.now() : 0;
		const playing = stored && now !== 0 && stored.trusted(now) ? stored : undefined;
		const caretText = block.rows[caret.row]!;
		const caretWidth = playing ? widths.at(caretText, caret.col) : sliceCells(caretText, caret.col, 1).width || 2;
		const cursor = { row: caret.row + sky, col: caret.col, width: caretWidth };
		if (now !== 0 && preparedGeneration !== controller.generation) prepare(cursor, width);
		if (usingStored !== !!playing) {
			controller.hidden();
			if (playing) playing.deleteInFrame(character.clear());
			usingStored = !!playing;
		}
		if (reduced) {
			pause();
			stored?.pause();
		}
		else if (edited) changed(cursor, now);
		if (config.shake && ruled && shakeInnerWidth(width) !== width) {
			const margin = " ".repeat(SHAKE_MARGIN + (offsets[0] ?? 0));
			for (const y of [sky, bottom]) rows[y] = margin + sliceCells(rows[y]!, 0, shakeInnerWidth(width)).text + "\x1b[0m";
		}
		// The sky rows can be off screen when the composer fills it; the caret row cannot.
		const root = driver && rows.length + 2 > driver.rows ? cursor.row : 0;
		if (playing) {
			rows[0] = dotRow(size, width, bottom, cursor);
			const discard = generation !== controller.generation;
			if (discard) generation = controller.generation;
			const current = characterClips();
			const fit = current?.fit(cursor.col, cursor.width, width);
			if (fit) playing.characterRow(current!, fit, cursor.col + fit.dx, now);
			else playing.hideCharacter(discard);
			playing.drawBurst(rows, cursor, width, bottom, metrics.widthPx, metrics.heightPx, now, edited, root);
			return { rows, covering: block.covering, cursor };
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
		rows[0] = dotRow(size, width, bottom, cursor);
		if (spriteSequence) rows[1] = spriteSequence;
		else rows[0] += character.clear();
		if (!size && particles.length) glyphRows.draw(rows, width, bottom, cursor, particles);
		if (restoreFrameHook && !reduced) stored?.markFallback(rows, root);
		return { rows, covering: block.covering, cursor: { row: cursor.row, col: cursor.col } };
	}

	// The public composer hooks don't expose the terminal caret. Keep omp's wrapping, IME,
	// selection and completion handling; decorate only the finished composer block.
	const hooks = [false, true].map(prefix => {
		const probe = { kind: "col", props: () => ({ role: prefix ? "omp.editor.shell" : "omp.editor" }) };
		const original = painterFor(probe);
		if (!original) throw new Error("Power Mode needs omp's terminal composer painter");
		let shellChildren: readonly PaintNode[] | undefined, lineChildren: readonly PaintNode[] | undefined;
		let line: PaintNode | undefined, field: PaintNode | undefined;
		const paint: Painter = (node, cx) => {
			const block = original(node, cx);
			if (!active) return block;
			const children = node.children();
			if (children !== shellChildren) {
				shellChildren = children;
				line = undefined;
				for (const child of children) if (child.key() === "line") { line = child; break; }
			}
			const fields = line?.children();
			if (fields !== lineChildren) {
				lineChildren = fields;
				field = undefined;
				if (fields) for (const child of fields) if (child.kind === "editor" || child.kind === "input") { field = child; break; }
			}
			return field ? decorate(block, field.props().text ?? "", cx.width, cx.images?.cell(), cx.reduceMotion, !!config.shake && node.props().term?.shape === "pi") : block;
		};
		return { probe, prefix, original, paint };
	});
	for (const hook of hooks) defineRolePainter("col", "omp.editor", hook.paint, { prefix: hook.prefix });
	bindDriver();
	// Registering a painter alone doesn't invalidate a previously cached field.
	const removeDecorator = composer.addDecorator(() => []);
	function detach() {
		active = false;
		clearTimeout(preparing);
		removeDecorator();
		pause();
		for (const hook of hooks) {
			if (painterFor(hook.probe) === hook.paint) defineRolePainter("col", "omp.editor", hook.original, { prefix: hook.prefix });
		}
		repaint();
		for (const stop of unsubscribe) stop();
		restoreFrameHook?.();
		stored?.detach();
		write(character.clear() + dots.clear());
	}
	return { detach, repaint };
}
