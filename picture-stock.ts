import { burstAtlas, burstSheet, type BurstPart, type BurstSheet } from "./burst-sheet.ts";
import { burst, type Particle } from "./particles.ts";

export const ANIMATED_PATTERNS = 48;
export const CROP_PATTERNS = 24;
export const BODY_PATTERNS = 2;

export type StockSheet = Omit<BurstSheet, "pngs"> & { pngs: readonly string[] };
export type StockAtlas = {
	/** Base64 PNG, or undefined when no picture has a visible pixel. */
	png: string | undefined;
	variants: (BurstPart | undefined)[][];
};

/**
 * Encoded burst pictures for one cell size. They carry no image ids, so they outlive the terminal's copies: a resize
 * or replay uploads them again without drawing them again. Whatever `prepare` has not reached is drawn on demand.
 */
export class PictureStock {
	readonly cellW: number;
	readonly cellH: number;
	private readonly interval: number;
	private readonly sheets = new Map<number, (StockSheet | undefined)[]>();
	private cropSeeds: Particle[][] | undefined;
	private startAtlas: StockAtlas | undefined;
	private readonly bodies: (StockAtlas | undefined)[] = Array(CROP_PATTERNS / BODY_PATTERNS).fill(undefined);

	constructor(cellW: number, cellH: number, interval: number) {
		this.cellW = cellW;
		this.cellH = cellH;
		this.interval = interval;
	}

	/** One `animate` burst. */
	sheet(caretWidth: number, index: number): StockSheet {
		let sheets = this.sheets.get(caretWidth);
		if (!sheets) this.sheets.set(caretWidth, sheets = Array(ANIMATED_PATTERNS).fill(undefined));
		const known = sheets[index];
		if (known) return known;
		const { pngs, ...sheet } = burstSheet(this.cellW, this.cellH, this.interval, caretWidth);
		return sheets[index] = { ...sheet, pngs: pngs.map(png => png.toString("base64")) };
	}

	get seeds(): readonly (readonly Particle[])[] {
		return this.cropSeeds ??= Array.from({ length: CROP_PATTERNS }, () => {
			const particles: Particle[] = [];
			burst(particles, 0, 0);
			return particles;
		});
	}

	/** The first picture of every `crop` pattern. */
	start(): StockAtlas {
		return this.startAtlas ??= this.atlas(this.seeds, 0, 1);
	}

	/** The later pictures of one page of `crop` patterns. */
	body(page: number): StockAtlas {
		const first = page * BODY_PATTERNS;
		return this.bodies[page] ??= this.atlas(this.seeds.slice(first, first + BODY_PATTERNS), 1);
	}

	/** Draws one missing picture. False when nothing was missing. */
	prepare(animate: boolean): boolean {
		if (animate) {
			// Wider carets are rare: they need the caret on a wide character.
			const index = this.sheets.get(1)?.indexOf(undefined) ?? 0;
			if (index < 0) return false;
			this.sheet(1, index);
			return true;
		}
		if (!this.startAtlas) {
			this.start();
			return true;
		}
		const page = this.bodies.indexOf(undefined);
		if (page < 0) return false;
		this.body(page);
		return true;
	}

	// The common one-cell caret mask; wider carets clip whole source cells at placement.
	private atlas(seeds: readonly (readonly Particle[])[], firstFrame: number, endFrame?: number): StockAtlas {
		const { png, variants } = burstAtlas(this.cellW, this.cellH, this.interval, 1, seeds, firstFrame, endFrame);
		return { png: png?.toString("base64"), variants };
	}
}
