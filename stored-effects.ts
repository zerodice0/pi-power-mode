import { randomInt } from "node:crypto";
import type { BurstPart, BurstSheet } from "./burst-sheet.ts";
import type { CharacterClips, CharacterFit } from "./character-clip.ts";
import type { CharacterController } from "./character-controller.ts";
import type { DotCursor } from "./dots.ts";
import { encodePng, KITTY_Z } from "./kitty.ts";
import { type Playback, place, placeAt, play, removeImage, removePlacement, storeAnimation, storeImage } from "./kitty-play.ts";
import type { Pose, StateName, StateSpan } from "./motion.ts";
import { advance, type Particle } from "./particles.ts";
import { ANIMATED_PATTERNS, BODY_PATTERNS, CROP_PATTERNS, PictureStock } from "./picture-stock.ts";

const TRUST_DELAY = 300;
const BURST_LIMIT = 24;
const ROOT_SLOT = 1;
const NO_TIMER = Number.POSITIVE_INFINITY;
const NO_POSE: Pose = { state: "idle", frame: 0, nextChangeAt: undefined };

export type Screen = "main" | "alternate";
type Options = {
	mode: Exclude<Playback, "repaint">;
	controller: CharacterController;
	interval: number;
	now(): number;
	write(text: string): void;
	repaint(): void;
	deferOutput(callback: () => void): boolean;
	schedule(callback: () => void, ms: number): () => void;
	restoreParticles?(particles: Particle[]): void;
};

type BurstPosition = { placement: number; col: number; row: number; start: number | undefined; removal: string };
type AnimatedBurst = BurstPosition & Omit<BurstSheet, "pngs"> & { id: number; play: string; prefix: string; expires: number };
type CropPool = {
	stock: PictureStock; startId: number; starts: (BurstPart | undefined)[];
	bodies: (BodyPage | undefined)[]; pending: number; last: number;
};
type BodyPage = { id: number; frames: (BurstPart | undefined)[][] };
type CropPlacement = { slot: number; id: number; col: number; row: number; cols: number; rows: number; x: number; y: number };
type CropBurst = Omit<BurstPosition, "placement" | "removal"> & {
	pool: CropPool; pattern: number; caretWidth: number; frame: number; slots: CropPlacement[]; shown: number; placedId: number;
};
type Burst = AnimatedBurst | CropBurst;
type CharacterAsset = {
	id: number; fit: CharacterFit; state: StateName; removal: string; start: string; startedFor?: number;
};

const APC_END = ";\x1b\\";

function relativePrefix(anchor: number, id: number, slot: number, cols: number, rows: number): string {
	return placeAt({ id: anchor, placement: ROOT_SLOT }, id, slot, cols, rows).slice(0, -APC_END.length);
}

function positioned(prefix: string, col: number, row: number): string {
	return prefix + (col ? `,H=${col}` : "") + (row ? `,V=${row}` : "") + APC_END;
}

function matchesRow(row: string | undefined, text: string): boolean {
	return row === text || (!!row && row.length === text.length + 4 && row.startsWith(text) && row.endsWith("\x1b[0m"));
}

export class StoredEffects {
	private readonly options: Options;
	private readonly animate: boolean;
	private trustedAt: number;
	private detached = false;
	private screen: Screen | undefined;
	private readonly retired: Partial<Record<Screen, string>> = {};
	private away = false;
	private uploads = "";
	private deletes = "";
	private uploadedThrough = 0;
	// A tick can send newer IDs before takeFrame flushes pending paint uploads.
	private readonly uploadedOutOfOrder = new Set<number>();
	private nextId = randomInt(0x1000000, 0x7f000000);
	// Reserve a placement that never exists: the host preserves the marker without a terminal side effect.
	private readonly sceneTag = removePlacement(this.nextId++, ROOT_SLOT);
	private anchor = 0;
	private rootPlacement = "";
	private rootRow = "";
	private rootPlaced = false;
	private rootIndex = 0;
	private rootLocal = 0;
	private width = 0;
	private bottom = 0;
	private paintedRoot = 0;
	private paintedCaret = 0;
	private paintedText = "";
	private paintedWidth = 0;
	private paintedBottom = 0;

	private stock: PictureStock | undefined;
	private readonly animatedPools = new Map<number, (AnimatedBurst | undefined)[]>();
	private poolWidth = 0;
	private animatedPool: (AnimatedBurst | undefined)[] | undefined;
	private cropPool: CropPool | undefined;
	private nextExpiry = NO_TIMER;
	private readonly bursts: Burst[] = [];
	private readonly awaiting: Burst[] = [];
	private liveCount = 0;
	private nextPlacement = ROOT_SLOT + 1;
	private cellW = 0;
	private cellH = 0;
	private burstDue = NO_TIMER;

	private clips: CharacterClips | undefined;
	private generation = -1;
	private readonly poses = new Map<CharacterFit, Partial<Record<StateName, CharacterAsset>>>();
	private shown: CharacterAsset | undefined;
	private shownFrame = 0;
	private shownCol = 0;
	private pendingPose: StateName | undefined;
	private visible: CharacterAsset | undefined;
	private visibleFrame = -1;
	private visibleCol = 0;
	private characterDue = NO_TIMER;
	private stateEnd = 0;
	private readonly span: StateSpan = { state: "idle", endsAt: undefined };
	private timerDue = NO_TIMER;
	private cancel: (() => void) | undefined;
	private draining = false;

	constructor(options: Options) {
		this.options = options;
		this.animate = options.mode === "animate";
		this.trustedAt = options.now() + TRUST_DELAY;
	}

	/** Draws one burst picture ahead of its first use. False when all of them are ready. */
	prepare(cellW: number, cellH: number): boolean {
		return this.stockFor(cellW, cellH).prepare(this.animate);
	}

	private stockFor(cellW: number, cellH: number): PictureStock {
		const stock = this.stock;
		if (stock && stock.cellW === cellW && stock.cellH === cellH) return stock;
		return this.stock = new PictureStock(cellW, cellH, this.options.interval);
	}

	trusted(now: number): boolean {
		return !this.away && !this.detached && now >= this.trustedAt;
	}

	/** The writer assembles row bytes first. Its prefix runs after clears but before the rows. */
	takeFrame(screen: Screen, rows: readonly string[]): string {
		let index = this.rootIndex;
		let row = rows[index];
		if (!row?.startsWith(this.sceneTag)) {
			index = 0;
			while (index < rows.length && !rows[index]!.startsWith(this.sceneTag)) index++;
			row = rows[index];
		}
		if (!row) {
			if (this.screen !== undefined && screen !== this.screen) {
				this.away = true;
				this.arm(NO_TIMER, 0);
			}
			return screen === this.screen ? this.takeScreenDeletes(screen) : this.takeRetired(screen);
		}
		this.rootIndex = index;
		const previous = this.screen;
		if (previous !== undefined && (this.away || screen !== previous)) {
			this.invalidate();
			this.away = false;
			this.screen = screen;
			if (screen !== previous) {
				this.retired[previous] = (this.retired[previous] ?? "") + this.takeDeletes();
			}
			return this.takeScreenDeletes(screen);
		}
		this.screen = screen;
		let commands = this.takeScreenDeletes(screen);
		if (!this.rootRow || !row.startsWith(this.rootRow)) return commands;
		commands += this.uploads;
		this.uploads = "";
		this.uploadedThrough = this.nextId - 1;
		this.uploadedOutOfOrder.clear();
		if (!this.rootPlaced) {
			this.rootPlaced = true;
			// Bootstrap at a harmless position. The root in this frame's new row moves every child with it.
			commands += `\x1b7\x1b[${this.paintedRoot + 1};1H${this.rootPlacement}\x1b8`;
		}

		// Confirm only a frame carrying the painted caret row, not a stale history flush.
		const latest = matchesRow(rows[index + this.paintedCaret - this.paintedRoot], this.paintedText);
		if (!latest) return commands;
		const moved = this.rootLocal !== this.paintedRoot || this.width !== this.paintedWidth || this.bottom !== this.paintedBottom;
		this.rootLocal = this.paintedRoot;
		this.width = this.paintedWidth;
		this.bottom = this.paintedBottom;
		if (moved) {
			const now = this.options.now();
			for (const burst of this.bursts) {
				if (burst.start === undefined) continue;
				if ("pool" in burst) commands += this.cropPicture(burst);
				else if (burst.expires > now) commands += this.animatedPicture(burst);
			}
		}
		if (this.awaiting.length) {
			const now = this.options.now();
			for (const burst of this.awaiting) {
				burst.start = now;
				if ("pool" in burst) {
					this.liveCount++;
					commands += this.cropPicture(burst);
				} else {
					burst.expires = now + burst.frames * this.options.interval;
					this.nextExpiry = Math.min(this.nextExpiry, burst.expires);
					commands += burst.play + this.animatedPicture(burst);
				}
			}
			this.awaiting.length = 0;
			if (!this.animate) this.armCrop(now);
		}
		if (this.shown) commands += this.putCharacter(this.shown, this.shownFrame, this.shownCol, moved);
		if (!this.animate && this.timerDue === NO_TIMER) this.armCrop(this.options.now());
		return commands;
	}

	/** Pass false inside a paint: it already shows the new state, and a request made there would get lost. */
	invalidate(repaint = true): void {
		const now = this.options.now();
		this.restoreParticles(now);
		this.trustedAt = now + TRUST_DELAY;
		this.deletes += this.resetStore();
		if (repaint) this.options.repaint();
	}

	private restoreParticles(now: number): void {
		const restore = this.options.restoreParticles;
		if (!restore || !this.bursts.length) return;
		const particles: Particle[] = [], clip: Particle[] = [];
		const interval = this.options.interval;
		for (const burst of this.bursts) {
			clip.length = 0;
			for (const p of ("pool" in burst ? burst.pool.stock.seeds[burst.pattern]! : burst.particles)) {
				clip.push({ ...p, x: p.x + burst.col, y: p.y + burst.row });
			}
			const timed = burst.start === undefined ? 0 : Math.floor((now - burst.start) / interval);
			const frame = "pool" in burst && !this.away ? burst.frame : timed;
			advance(clip, frame * interval);
			for (const p of clip) particles.push(p);
		}
		if (particles.length) restore(particles);
	}

	deleteInFrame(commands: string): void {
		this.deletes += commands;
	}

	markFallback(rows: string[], root: number): void {
		rows[root] = this.sceneTag + rows[root];
	}

	typed(now = this.options.now()): void {
		this.options.controller.typedInPaint(now);
		if (!this.animate && this.shown?.state === "idle") this.characterDue = 0;
	}

	drawBurst(rows: string[], cursor: DotCursor, width: number, bottom: number, cellW: number, cellH: number, now: number,
		edited: boolean, root = 0): void {
		if (!this.anchor) this.createAnchor();
		if (edited) {
			if (cellW !== this.cellW || cellH !== this.cellH) {
				this.restoreParticles(now);
				this.deletes += this.clearBursts(true);
				this.cellW = cellW;
				this.cellH = cellH;
			}
			if (this.animate) {
				if (now >= this.nextExpiry) this.expireAnimated(now);
			} else if (this.burstDue === NO_TIMER) this.burstDue = now + this.options.interval;
			if (this.bursts.length === BURST_LIMIT) this.evict(this.bursts.shift()!);
			const burst = this.animate ? this.animatedBurst(cursor.width, now) : this.cropBurst(cursor.width);
			burst.col = cursor.col;
			burst.row = cursor.row;
			this.bursts.push(burst);
			this.awaiting.push(burst);
		}
		this.paintedRoot = root;
		this.paintedCaret = cursor.row;
		this.paintedWidth = width;
		this.paintedBottom = bottom;
		rows[root] = this.rootRow + rows[root];
		this.paintedText = rows[cursor.row]!;
	}

	characterRow(clips: CharacterClips, fit: CharacterFit, col: number, now: number): void {
		const controller = this.options.controller;
		if (clips !== this.clips) {
			this.deletes += this.clearCharacter(true);
			this.clips = clips;
			this.generation = controller.generation;
		}
		this.shownCol = col;
		if (this.animate) {
			const { state, endsAt } = controller.peekState(this.span, now);
			if (this.shown?.fit !== fit || this.shown.state !== state) this.shown = this.characterAsset(fit, state);
			this.stateEnd = endsAt ?? 0;
			this.armAnimate(now);
		} else {
			if (this.shown?.fit !== fit || this.pendingPose || now >= this.characterDue) {
				this.pendingPose = undefined;
				this.readCropPose(fit, false);
			}
			this.armCrop(now);
		}
		if (!controller.visible) controller.shown(NO_POSE, this.characterEvent);
	}

	hideCharacter(discard: boolean): void {
		if (!this.shown && !discard) return;
		this.deletes += this.clearCharacter(discard);
		const now = this.options.now();
		if (this.animate) this.armAnimate(now);
		else this.armCrop(now);
	}

	pause(): void {
		this.deletes += this.clearCharacter(false) + this.clearBursts(false);
		this.arm(NO_TIMER, 0);
	}

	detach(): void {
		this.detached = true;
		const cleanup = this.takeDeletes() + this.resetStore();
		if (cleanup && this.screen !== undefined && !this.away) this.options.write(cleanup);
	}

	private takeScreenDeletes(screen: Screen): string {
		return this.takeRetired(screen) + this.takeDeletes();
	}

	private takeRetired(screen: Screen): string {
		const commands = this.retired[screen];
		if (commands) delete this.retired[screen];
		return commands ?? "";
	}

	private takeDeletes(): string {
		const commands = this.deletes;
		this.deletes = "";
		return commands;
	}

	private resetStore(): string {
		const cleanup = this.clearCharacter(true) + this.clearBursts(true) + (this.anchor ? removeImage(this.anchor) : "");
		this.uploads = this.rootRow = this.rootPlacement = "";
		this.uploadedOutOfOrder.clear();
		this.rootPlaced = false;
		this.anchor = 0;
		this.arm(NO_TIMER, 0);
		return cleanup;
	}

	private evict(burst: Burst): void {
		if (burst.start === undefined) this.awaiting.shift();
		if ("pool" in burst) {
			if (burst.start !== undefined) {
				this.deletes += this.trimParts(burst);
				this.liveCount--;
			}
		} else {
			if (burst.start !== undefined) this.deletes += burst.removal;
			burst.expires = 0;
		}
	}

	private expireAnimated(now: number): void {
		const bursts = this.bursts as AnimatedBurst[];
		let kept = 0, next = NO_TIMER;
		for (let i = 0; i < bursts.length; i++) {
			const burst = bursts[i]!;
			const expires = burst.expires;
			if (expires <= now) continue;
			if (kept !== i) bursts[kept] = burst;
			kept++;
			if (expires < next) next = expires;
		}
		bursts.length = kept;
		this.nextExpiry = next;
	}

	private createAnchor(): void {
		const id = this.anchor = this.nextId++;
		this.uploads += storeImage(encodePng(1, 1, new Uint8Array(4)), id);
		this.rootPlacement = place(id, ROOT_SLOT, 1, 1);
		this.rootRow = `${this.sceneTag}\x1b7\x1b[1G${this.rootPlacement}\x1b8`;
	}

	private animatedBurst(caretWidth: number, now: number): AnimatedBurst {
		let pool = caretWidth === this.poolWidth ? this.animatedPool : this.animatedPools.get(caretWidth);
		if (!pool) this.animatedPools.set(caretWidth, pool = Array(ANIMATED_PATTERNS));
		this.animatedPool = pool;
		this.poolWidth = caretWidth;
		let index = (Math.random() * ANIMATED_PATTERNS) | 0;
		let asset = pool[index];
		while (asset && asset.expires > now) {
			index = (index + 1) % ANIMATED_PATTERNS;
			asset = pool[index];
		}
		if (!asset) {
			const id = this.nextId++, placement = this.nextPlacement++;
			const { pngs, ...sheet } = this.stockFor(this.cellW, this.cellH).sheet(caretWidth, index);
			this.uploads += storeAnimation(pngs, Array<number>(sheet.frames).fill(this.options.interval), id);
			asset = pool[index] = { ...sheet, id, placement, removal: removePlacement(id, placement), play: play(id, false),
				prefix: relativePrefix(this.anchor, id, placement, sheet.cols, sheet.rows), expires: 0, col: 0, row: 0, start: undefined };
		}
		asset.expires = NO_TIMER;
		asset.start = undefined;
		return asset;
	}

	private cropBurst(caretWidth: number): CropBurst {
		let pool = this.cropPool;
		let pattern = (Math.random() * (CROP_PATTERNS - (pool && pool.last >= 0 ? 1 : 0))) | 0;
		if (!pool) {
			const stock = this.stockFor(this.cellW, this.cellH);
			const { png, variants } = stock.start();
			const startId = png ? this.nextId++ : 0;
			if (png) this.uploads += storeImage(png, startId);
			pool = { stock, startId, starts: variants.map(frames => frames[0]),
				bodies: Array(CROP_PATTERNS / BODY_PATTERNS), pending: -1, last: -1 };
			this.cropPool = pool;
		}
		if (pool.last >= 0 && pattern >= pool.last) pattern++;
		const page = Math.floor(pattern / BODY_PATTERNS);
		// Draw cold strokes from one page until its first tick; warmed pages remain eligible.
		if (!pool.bodies[page]) {
			if (pool.pending < 0) pool.pending = page;
			else if (pool.pending !== page) {
				pattern = pool.pending * BODY_PATTERNS + pattern % BODY_PATTERNS;
				if (pattern === pool.last) pattern = pool.pending * BODY_PATTERNS + (pattern + 1) % BODY_PATTERNS;
			}
		}
		pool.last = pattern;
		return { pool, pattern, caretWidth, slots: [], col: 0, row: 0, start: undefined, frame: 0, shown: 0, placedId: 0 };
	}

	private imageUploaded(id: number): boolean {
		return id > 0 && (id <= this.uploadedThrough || this.uploadedOutOfOrder.has(id));
	}

	private animatedPicture(burst: AnimatedBurst): string {
		const left = burst.col - burst.left, top = burst.row - burst.up;
		if (left >= 0 && top >= 0 && left + burst.cols <= this.width && top + burst.rows <= this.bottom + 1) {
			return positioned(burst.prefix, left, top - this.rootLocal);
		}
		const col = Math.max(0, left), row = Math.max(0, top);
		const cols = Math.min(this.width, left + burst.cols) - col;
		const rows = Math.min(this.bottom + 1, top + burst.rows) - row;
		if (cols <= 0 || rows <= 0) return burst.removal;
		const { cellW, cellH } = this;
		return placeAt({ id: this.anchor, placement: ROOT_SLOT, dx: col, dy: row - this.rootLocal }, burst.id, burst.placement, cols, rows,
			{ x: (col - left) * cellW, y: (row - top) * cellH, w: cols * cellW, h: rows * cellH });
	}

	private cropPicture(burst: CropBurst): string {
		const { pool, pattern, frame } = burst;
		const body = frame ? pool.bodies[Math.floor(pattern / BODY_PATTERNS)] : undefined;
		const id = frame ? body?.id ?? 0 : pool.startId;
		const part = frame ? body?.frames[pattern % BODY_PATTERNS]?.[frame - 1] : pool.starts[pattern];
		if (!part || !this.imageUploaded(id)) return this.trimParts(burst);
		let commands = burst.placedId === id ? "" : this.trimParts(burst);
		burst.placedId = id;
		const previouslyShown = burst.shown;
		burst.shown = 0;
		const left = burst.col + part.col, top = burst.row + part.row;
		const col = Math.max(0, left), row = Math.max(0, top);
		const right = Math.min(this.width, left + part.cols), bottom = Math.min(this.bottom + 1, top + part.rows);
		if (part.caret < burst.caretWidth && row <= burst.row && burst.row < bottom) {
			const holeLeft = Math.max(col, burst.col + 1), holeRight = Math.min(right, burst.col + burst.caretWidth);
			if (holeLeft < holeRight) {
				commands += this.placePart(burst, part, col, row, right, burst.row);
				commands += this.placePart(burst, part, col, burst.row, holeLeft, burst.row + 1);
				commands += this.placePart(burst, part, holeRight, burst.row, right, burst.row + 1);
				commands += this.placePart(burst, part, col, burst.row + 1, right, bottom);
			} else commands += this.placePart(burst, part, col, row, right, bottom);
		} else commands += this.placePart(burst, part, col, row, right, bottom);
		for (let i = burst.shown; i < previouslyShown; i++) {
			const old = burst.slots[i]!;
			commands += removePlacement(id, old.slot);
			old.id = 0;
		}
		return commands;
	}

	private placePart(burst: CropBurst, part: BurstPart, col: number, top: number, right: number, bottom: number): string {
		const cols = right - col, rows = bottom - top;
		if (cols <= 0 || rows <= 0) return "";
		const { cellW, cellH } = this;
		const x = part.x + (col - burst.col - part.col) * cellW;
		const y = part.y + (top - burst.row - part.row) * cellH;
		const row = top - this.rootLocal, id = burst.placedId, index = burst.shown++;
		let old = burst.slots[index];
		if (!old) burst.slots[index] = old = { slot: this.nextPlacement++, id: 0, col, row, cols, rows, x, y };
		if (old.id === id && old.col === col && old.row === row && old.cols === cols && old.rows === rows && old.x === x && old.y === y) return "";
		old.id = id; old.col = col; old.row = row; old.cols = cols; old.rows = rows; old.x = x; old.y = y;
		return `\x1b_Gq=2,a=p,i=${id},p=${old.slot},C=1,P=${this.anchor},Q=${ROOT_SLOT},c=${cols},r=${rows},z=${KITTY_Z}` +
			`,x=${x},y=${y},w=${cols * cellW},h=${rows * cellH},H=${col},V=${row}${APC_END}`;
	}

	private trimParts(burst: CropBurst): string {
		let commands = "";
		for (let i = 0; i < burst.shown; i++) {
			const old = burst.slots[i]!;
			commands += removePlacement(burst.placedId, old.slot);
			old.id = 0;
		}
		burst.shown = 0;
		return commands;
	}

	private characterAsset(fit: CharacterFit, state: StateName): CharacterAsset {
		let states = this.poses.get(fit);
		if (!states) this.poses.set(fit, states = {});
		const known = states[state];
		if (known) return known;
		const id = this.nextId++;
		let start = "";
		if (this.animate) {
			const pngs = this.clips!.pngs(fit, state);
			if (state === "idle") this.uploads += storeImage(pngs[0]!, id);
			else {
				this.uploads += storeAnimation(pngs, this.options.controller.character!.timings[state].delays, id);
				start = play(id, state === "dance");
			}
		} else this.uploads += storeImage(this.clips!.atlas(fit, state), id);
		return states[state] = { id, fit, state, removal: removePlacement(id, ROOT_SLOT), start };
	}

	private putCharacter(asset: CharacterAsset, frame: number, col: number, moved = false): string {
		const previous = this.visible;
		let commands = previous && previous !== asset ? previous.removal : "";
		if (asset.start && asset.state !== "dance" && asset.startedFor !== this.stateEnd) {
			commands += asset.start;
			asset.startedFor = this.stateEnd;
		} else if (asset.state === "dance" && asset.startedFor === undefined) {
			commands += asset.start;
			asset.startedFor = 0;
		}
		if (!moved && previous === asset && this.visibleFrame === frame && this.visibleCol === col) return commands;
		this.visible = asset;
		this.visibleFrame = frame;
		this.visibleCol = col;
		const { fit } = asset;
		return commands + placeAt({ id: this.anchor, placement: ROOT_SLOT, dx: col, dy: 1 - this.rootLocal }, asset.id, ROOT_SLOT,
			fit.cols, fit.rows, this.animate ? undefined : { x: 0, y: frame * fit.height, w: fit.width, h: fit.height });
	}

	private readCropPose(fit: CharacterFit, direct: boolean): string {
		const { state, frame, nextChangeAt } = this.options.controller.peek(true);
		this.characterDue = nextChangeAt ?? NO_TIMER;
		const known = this.poses.get(fit)?.[state];
		if (direct && (!known || !this.imageUploaded(known.id))) {
			if (this.pendingPose !== state) this.options.repaint();
			this.pendingPose = state;
			return "";
		}
		const asset = this.shown = known ?? this.characterAsset(fit, state);
		this.shownFrame = frame;
		return direct && this.visible ? this.putCharacter(asset, frame, this.visibleCol) : "";
	}

	private readonly characterEvent = () => {
		if (this.away || !this.shown || this.generation !== this.options.controller.generation) return;
		const now = this.options.now();
		if (this.animate) this.animateTick(now);
		else {
			this.characterDue = now;
			if (this.rootPlaced && !this.draining) this.cropTick(now);
		}
	};

	private animateTick(now: number): void {
		const asset = this.shown;
		if (!asset) return;
		const { state, endsAt } = this.options.controller.peekState(this.span, now);
		this.stateEnd = endsAt ?? 0;
		if (asset.state !== state || (asset.start && state !== "dance" && asset.startedFor !== this.stateEnd)) {
			const next = this.poses.get(asset.fit)?.[state];
			if (this.rootPlaced && this.visible && next && next.id <= this.uploadedThrough) {
				this.shown = next;
				this.writeDirect(this.putCharacter(next, 0, this.visibleCol));
			} else {
				this.options.repaint();
				return;
			}
		}
		this.armAnimate(now);
	}

	private readonly resume = () => {
		this.draining = false;
		if (!this.detached && !this.away && this.rootPlaced) this.cropTick(this.options.now(), true);
	};

	private cropTick(now: number, afterDrain = false): void {
		if (this.options.deferOutput(this.resume)) {
			this.draining = true;
			this.arm(NO_TIMER, now);
			return;
		}
		let commands = "";
		if (this.liveCount && now >= this.burstDue) {
			const { interval } = this.options;
			const late = now - this.burstDue;
			const bursts = this.bursts as CropBurst[];
			let kept = 0;
			for (let i = 0; i < bursts.length; i++) {
				const burst = bursts[i]!;
				if (burst.start !== undefined) {
					const skipped = afterDrain ? Math.floor((now - Math.max(this.burstDue, burst.start)) / interval) : 0;
					burst.frame += 1 + skipped;
					const { pool, pattern } = burst;
					const page = Math.floor(pattern / BODY_PATTERNS);
					let body = pool.bodies[page];
					if (!body) {
						const { png, variants } = pool.stock.body(page);
						const id = png ? this.nextId++ : 0;
						if (png) {
							commands += storeImage(png, id);
							// Do not mark older pending paint uploads as sent when a tick goes first.
							if (this.uploads) this.uploadedOutOfOrder.add(id);
							else this.uploadedThrough = id;
						}
						body = pool.bodies[page] = { id, frames: variants };
						if (pool.pending === page) pool.pending = -1;
					}
					if (burst.frame > body.frames[pattern % BODY_PATTERNS]!.length) {
						commands += this.trimParts(burst);
						this.liveCount--;
						continue;
					}
					commands += this.cropPicture(burst);
				}
				if (kept !== i) bursts[kept] = burst;
				kept++;
			}
			bursts.length = kept;
			this.burstDue = this.liveCount || this.awaiting.length
				? this.burstDue + (Math.floor(late / interval) + 1) * interval : NO_TIMER;
		}
		if (this.shown && now >= this.characterDue) commands += this.readCropPose(this.shown.fit, true);
		this.writeDirect(commands);
		this.armCrop(now);
	}

	private writeDirect(commands: string): void {
		if (commands) this.options.write(`\x1b[?2026h${commands}\x1b[?2026l`);
	}

	private armCrop(now: number): void {
		if (!this.away && !this.draining && this.rootPlaced) this.arm(Math.min(this.liveCount ? this.burstDue : NO_TIMER, this.characterDue), now);
	}

	private armAnimate(now: number): void {
		if (!this.away) this.arm(this.stateEnd || NO_TIMER, now);
	}

	private arm(due: number, now: number): void {
		if (due === this.timerDue || (this.animate && due !== NO_TIMER && this.timerDue < due)) return;
		this.cancel?.();
		this.cancel = undefined;
		this.timerDue = due;
		if (due === NO_TIMER) return;
		this.cancel = this.options.schedule(() => {
			this.cancel = undefined;
			this.timerDue = NO_TIMER;
			const time = this.options.now();
			if (this.animate) this.animateTick(time);
			else this.cropTick(time);
		}, Math.max(1, due - now));
	}

	private clearBursts(images: boolean): string {
		let commands = "";
		for (const pool of this.animatedPools.values()) {
			for (const asset of pool) {
				if (!asset) continue;
				commands += images ? removeImage(asset.id) : asset.removal;
				asset.expires = 0;
			}
		}
		if (images) {
			const pool = this.cropPool;
			if (pool) {
				if (pool.startId) commands += removeImage(pool.startId);
				for (const body of pool.bodies) if (body?.id) commands += removeImage(body.id);
			}
			this.animatedPools.clear();
			this.animatedPool = this.cropPool = undefined;
			this.poolWidth = 0;
		} else {
			for (const burst of this.bursts) if ("pool" in burst) commands += this.trimParts(burst);
		}
		this.bursts.length = this.awaiting.length = 0;
		this.liveCount = 0;
		this.burstDue = this.nextExpiry = NO_TIMER;
		return commands;
	}

	private clearCharacter(images: boolean): string {
		let commands = this.visible?.removal ?? "";
		if (this.shown) this.options.controller.hidden();
		if (images) {
			for (const states of this.poses.values()) for (const asset of Object.values(states)) commands += removeImage(asset.id);
			this.poses.clear();
			this.clips = undefined;
		}
		this.visible = this.shown = undefined;
		this.characterDue = NO_TIMER;
		this.pendingPose = undefined;
		this.stateEnd = 0;
		return commands;
	}
}
