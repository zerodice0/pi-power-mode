import { randomInt } from "node:crypto";
import { burstAtlas, burstSheet, type BurstSheet } from "./burst-sheet.ts";
import type { CharacterClips, CharacterFit } from "./character-clip.ts";
import type { CharacterController } from "./character-controller.ts";
import type { DotCursor } from "./dots.ts";
import { encodePng, KITTY_Z } from "./kitty.ts";
import { type Playback, place, placeAt, play, removeImage, removePlacement, storeAnimation, storeImage } from "./kitty-play.ts";
import type { Pose, StateName, StateSpan } from "./motion.ts";
import { advance, type Particle } from "./particles.ts";

const TRUST_DELAY = 300;
const BURST_LIMIT = 24;
const ANIMATED_PATTERNS = 48;
const ATLAS_PATTERNS = 6;
const CROP_PATTERNS = 24;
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
type PackedPicture = { col: number; row: number; cols: number; rows: number; y: number; source: string };
type PackedBurst = { id: number; pictures: (PackedPicture | undefined)[]; particles: readonly Particle[] };
type PackedPool = { pages: (PackedBurst[] | undefined)[]; last: number };
type CropBurst = BurstPosition & { asset: PackedBurst; prefix: string; frame: number; visible: boolean };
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

	private readonly animatedPools = new Map<number, (AnimatedBurst | undefined)[]>();
	private readonly packedPools = new Map<number, PackedPool>();
	private poolWidth = 0;
	private animatedPool: (AnimatedBurst | undefined)[] | undefined;
	private packedPool: PackedPool | undefined;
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
				if ("asset" in burst) commands += this.cropPicture(burst);
				else if (burst.expires > now) commands += this.animatedPicture(burst);
			}
		}
		if (this.awaiting.length) {
			const now = this.options.now();
			for (const burst of this.awaiting) {
				burst.start = now;
				if ("asset" in burst) {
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
			for (const p of ("asset" in burst ? burst.asset.particles : burst.particles)) {
				clip.push({ ...p, x: p.x + burst.col, y: p.y + burst.row });
			}
			const timed = burst.start === undefined ? 0 : Math.floor((now - burst.start) / interval);
			const frame = "asset" in burst && !this.away ? burst.frame : timed;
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
		this.rootPlaced = false;
		this.anchor = 0;
		this.arm(NO_TIMER, 0);
		return cleanup;
	}

	private evict(burst: Burst): void {
		if (burst.start === undefined) this.awaiting.shift();
		else this.deletes += burst.removal;
		if ("asset" in burst) {
			if (burst.start !== undefined) this.liveCount--;
		} else burst.expires = 0;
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
			const { pngs, ...sheet } = burstSheet(this.cellW, this.cellH, this.options.interval, caretWidth);
			this.uploads += storeAnimation(pngs, Array<number>(sheet.frames).fill(this.options.interval), id);
			asset = pool[index] = { ...sheet, id, placement, removal: removePlacement(id, placement), play: play(id, false),
				prefix: relativePrefix(this.anchor, id, placement, sheet.cols, sheet.rows), expires: 0, col: 0, row: 0, start: undefined };
		}
		asset.expires = NO_TIMER;
		asset.start = undefined;
		return asset;
	}

	private cropBurst(caretWidth: number): CropBurst {
		let pool = caretWidth === this.poolWidth ? this.packedPool : this.packedPools.get(caretWidth);
		if (!pool) this.packedPools.set(caretWidth, pool = { pages: Array(CROP_PATTERNS / ATLAS_PATTERNS), last: -1 });
		this.packedPool = pool;
		this.poolWidth = caretWidth;
		let pattern = (Math.random() * (CROP_PATTERNS - (pool.last < 0 ? 0 : 1))) | 0;
		if (pool.last >= 0 && pattern >= pool.last) pattern++;
		pool.last = pattern;
		const page = Math.floor(pattern / ATLAS_PATTERNS);
		let assets = pool.pages[page];
		if (!assets) {
			const id = this.nextId++;
			const { png, variants, particles } = burstAtlas(this.cellW, this.cellH, this.options.interval, caretWidth, ATLAS_PATTERNS);
			this.uploads += storeImage(png, id);
			assets = pool.pages[page] = variants.map((pictures, i) => ({ id, particles: particles[i]!, pictures: pictures.map(picture => picture && {
				...picture,
				source: `,c=${picture.cols},r=${picture.rows},z=${KITTY_Z},x=0,y=${picture.y},w=${picture.cols * this.cellW},h=${picture.rows * this.cellH}`,
			}) }));
		}
		const asset = assets[pattern % ATLAS_PATTERNS]!;
		const placement = this.nextPlacement++;
		return { asset, placement, removal: removePlacement(asset.id, placement),
			prefix: `\x1b_Gq=2,a=p,i=${asset.id},p=${placement},C=1,P=${this.anchor},Q=${ROOT_SLOT}`,
			col: 0, row: 0, start: undefined, frame: 0, visible: false };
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
		const picture = burst.asset.pictures[burst.frame];
		if (picture) {
			const left = burst.col + picture.col, top = burst.row + picture.row;
			const right = left + picture.cols, bottom = top + picture.rows;
			if (left >= 0 && top >= 0 && right <= this.width && bottom <= this.bottom + 1) {
				burst.visible = true;
				return `${burst.prefix}${picture.source},H=${left},V=${top - this.rootLocal}${APC_END}`;
			}
			const col = Math.max(0, left), row = Math.max(0, top);
			const cols = Math.min(this.width, right) - col, rows = Math.min(this.bottom + 1, bottom) - row;
			if (cols > 0 && rows > 0) {
				burst.visible = true;
				const { cellW, cellH } = this;
				const source = `,c=${cols},r=${rows},z=${KITTY_Z},x=${(col - left) * cellW},y=${picture.y + (row - top) * cellH},w=${cols * cellW},h=${rows * cellH}`;
				return `${burst.prefix}${source},H=${col},V=${row - this.rootLocal}${APC_END}`;
			}
		}
		if (!burst.visible) return "";
		burst.visible = false;
		return burst.removal;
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
		if (direct && (!known || known.id > this.uploadedThrough)) {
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
					if (burst.frame >= burst.asset.pictures.length - 1) {
						commands += burst.removal;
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
			for (const pool of this.packedPools.values()) {
				for (const assets of pool.pages) if (assets) commands += removeImage(assets[0]!.id);
			}
			this.animatedPools.clear();
			this.packedPools.clear();
			this.animatedPool = this.packedPool = undefined;
			this.poolWidth = 0;
		} else {
			for (const burst of this.bursts) if ("asset" in burst) commands += burst.removal;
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
