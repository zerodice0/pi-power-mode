import { type Character, STATE_NAMES } from "./character.ts";
import { encodePng } from "./kitty.ts";
import { type CharacterLayout, placeSprite } from "./layout.ts";
import type { StateName } from "./motion.ts";
import { paste, type Sprite } from "./sprite.ts";

/** Canvas shared by every frame of every state for one caret situation. */
export type CharacterFit = {
	/** First canvas column minus the caret column. */
	dx: number;
	cols: number;
	rows: number;
	width: number;
	height: number;
};

type Source = { sprite: Sprite; lift: number };
type WidthCache = { leftCap: number; rightCap: number; byLeft: Map<number, Map<number, CharacterFit>> };
type FitData = {
	caretCol: number;
	caretWidth: number;
	screenCols: number;
	pngs: Partial<Record<StateName, Buffer[]>>;
	atlases: Partial<Record<StateName, Buffer>>;
};

export class CharacterClips {
	private readonly sources = {} as Record<StateName, Source[]>;
	private readonly widest: Source;
	private readonly fits = new Map<number, WidthCache>();
	private readonly data = new WeakMap<CharacterFit, FitData>();
	private readonly layout: CharacterLayout;
	private cachedWidth = 0;
	private cachedLimits: WidthCache | undefined;
	private cachedLeft = -1;
	private cachedRight = -1;
	private cachedFit: CharacterFit | undefined;

	constructor(character: Character, layout: CharacterLayout) {
		this.layout = layout;
		let widest: Source | undefined;
		for (const state of STATE_NAMES) {
			const sources: Source[] = [];
			for (let frame = 0; frame < character.timings[state].delays.length; frame++) {
				const source = character.render({ state, frame }, layout.scale);
				if (!widest || source.sprite.width > widest.sprite.width) widest = source;
				if (state !== "idle" || frame === 0) sources.push(source);
			}
			this.sources[state] = sources;
		}
		this.widest = widest!;
	}

	/** Undefined when any frame is wider than the screen. */
	fit(caretCol: number, caretWidth: number, screenCols: number): CharacterFit | undefined {
		const cell = this.layout.cellW;
		const width = this.widest.sprite.width;
		if (width > screenCols * cell) return undefined;
		let cache = caretWidth === this.cachedWidth ? this.cachedLimits : this.fits.get(caretWidth);
		if (!cache) {
			// At these distances even the widest frame fits without clamping.
			const offset = Math.round((caretWidth * cell - width) / 2);
			const leftCap = Math.max(0, Math.ceil(-offset / cell));
			const rightCap = Math.max(0, Math.ceil((offset + width - caretWidth * cell) / cell));
			cache = { leftCap, rightCap, byLeft: new Map() };
			this.fits.set(caretWidth, cache);
		}
		const left = Math.min(caretCol, cache.leftCap);
		const right = Math.min(screenCols - caretCol - caretWidth, cache.rightCap);
		if (this.cachedFit && caretWidth === this.cachedWidth && left === this.cachedLeft && right === this.cachedRight) return this.cachedFit;
		this.cachedWidth = caretWidth;
		this.cachedLimits = cache;
		this.cachedLeft = left;
		this.cachedRight = right;
		let byRight = cache.byLeft.get(left);
		const cached = byRight?.get(right);
		if (cached) return this.cachedFit = cached;
		if (!byRight) cache.byLeft.set(left, byRight = new Map());

		// Centering and clamping keep every narrower frame inside the widest one's columns.
		const { sprite, lift } = this.widest;
		const placed = placeSprite(this.layout, sprite, lift, caretCol, caretWidth, screenCols)!;
		const fit: CharacterFit = {
			dx: placed.col - caretCol, cols: placed.cols,
			rows: this.layout.imageRows, width: placed.imageWidth, height: this.layout.imageHeight,
		};
		byRight.set(right, fit);
		this.data.set(fit, { caretCol, caretWidth, screenCols, pngs: {}, atlases: {} });
		return this.cachedFit = fit;
	}

	private placement(fit: CharacterFit, data: FitData, source: Source) {
		const { caretCol, caretWidth, screenCols } = data;
		const placed = placeSprite(this.layout, source.sprite, source.lift, caretCol, caretWidth, screenCols)!;
		const x = (placed.col - caretCol - fit.dx) * this.layout.cellW + placed.x;
		return { x, y: placed.y };
	}

	private png(fit: CharacterFit, data: FitData, source: Source): Buffer {
		const { sprite } = source;
		const { x, y } = this.placement(fit, data, source);
		return encodePng(fit.width, fit.height, paste(fit.width, fit.height, sprite, x, y));
	}

	/** Encodes one missing state. False when nothing was missing. */
	prepare(fit: CharacterFit, animate: boolean): boolean {
		const data = this.data.get(fit)!;
		const known = animate ? data.pngs : data.atlases;
		for (const state of STATE_NAMES) {
			if (known[state]) continue;
			if (animate) this.pngs(fit, state);
			else this.atlas(fit, state);
			return true;
		}
		return false;
	}

	/** One full-canvas PNG per frame (idle: only the still frame 0). */
	pngs(fit: CharacterFit, state: StateName): Buffer[] {
		const data = this.data.get(fit)!;
		return data.pngs[state] ??= this.sources[state].map(source => this.png(fit, data, source));
	}

	/** The whole clip, with frame n at y = n * fit.height. */
	atlas(fit: CharacterFit, state: StateName): Buffer {
		const data = this.data.get(fit)!;
		const cached = data.atlases[state];
		if (cached) return cached;
		const sources = this.sources[state];
		const count = sources.length;
		if (count === 1) return data.atlases[state] = this.png(fit, data, sources[0]!);
		const { width, height } = fit;
		const rgba = new Uint8Array(width * height * count * 4);
		for (let frame = 0; frame < count; frame++) {
			const source = sources[frame]!;
			const { sprite } = source;
			const { x, y } = this.placement(fit, data, source);
			const stride = sprite.width * 4;
			// Copy into the frame's slice directly, without a temporary canvas per picture.
			for (let row = Math.max(0, -y); row < Math.min(sprite.height, height - y); row++) {
				rgba.set(sprite.rgba.subarray(row * stride, (row + 1) * stride), ((frame * height + y + row) * width + x) * 4);
			}
		}
		return data.atlases[state] = encodePng(width, height * count, rgba);
	}
}
