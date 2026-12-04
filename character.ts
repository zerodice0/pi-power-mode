import boxbot from "./characters/boxbot.ts";
import bun from "./characters/bun.ts";
import jelly from "./characters/jelly.ts";
import kidori from "./characters/kidori.ts";
import { DOTMAP_TIMINGS, type StateName, type Timings } from "./motion.ts";
import { type Sprite, fitWithin, scaleNearest, squashHeight } from "./sprite.ts";

/** Dot maps are drawn on a grid of this many pixels per side. */
export const DOT_GRID = 24;
/** Custom images are fitted into this many grid pixels (the rest of the grid is room for the jump). */
export const CUSTOM_FIT = 20;

export const STATE_NAMES: readonly StateName[] = ["idle", "dance", "jump", "collapse"];
export const BUILTIN_NAMES = ["kidori", "bun", "boxbot", "jelly"] as const;
export const DEFAULT_CHARACTER = "kidori";

export type DotMap = {
	name: string;
	size: number;
	palette: Readonly<Record<string, string>>;
	states: Readonly<Record<StateName, readonly (readonly string[])[]>>;
};

export type CharacterPose = { state: StateName; frame: number };

export type Character = {
	name: string;
	custom: boolean;
	timings: Timings;
	/**
	 * The picture for a pose at `scale` (one grid pixel = `scale` screen pixels) and how far it is lifted, in screen
	 * pixels. Dot maps carry their motion in the frames; custom images are moved and flattened here.
	 */
	render(pose: CharacterPose, scale: number): { sprite: Sprite; lift: number };
};

function parseColor(value: string): [number, number, number] {
	const m = /^#([0-9a-fA-F]{6})$/.exec(value);
	if (!m) throw new Error(`bad palette color ${JSON.stringify(value)}`);
	const n = Number.parseInt(m[1]!, 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Turns palette-key rows into RGBA. Throws on a wrong size or an unknown palette key. */
export function dotMapFrame(rows: readonly string[], palette: Readonly<Record<string, string>>, size: number): Sprite {
	if (rows.length !== size) throw new Error(`expected ${size} rows, got ${rows.length}`);
	const rgba = new Uint8Array(size * size * 4);
	for (let y = 0; y < size; y++) {
		const row = rows[y]!;
		if (row.length !== size) throw new Error(`row ${y} has ${row.length} columns, expected ${size}`);
		for (let x = 0; x < size; x++) {
			const key = row[x]!;
			if (key === ".") continue;
			const hex = palette[key];
			if (hex === undefined) throw new Error(`unknown palette key ${JSON.stringify(key)} at row ${y}`);
			const [r, g, b] = parseColor(hex);
			rgba.set([r, g, b, 255], (y * size + x) * 4);
		}
	}
	return { width: size, height: size, rgba };
}

export function loadDotMap(map: DotMap): Character {
	const states = {} as Record<StateName, Sprite[]>;
	for (const state of STATE_NAMES) {
		const frames = map.states[state];
		if (!frames || frames.length !== DOTMAP_TIMINGS[state].delays.length) {
			throw new Error(`${map.name}: ${state} needs ${DOTMAP_TIMINGS[state].delays.length} frames`);
		}
		states[state] = frames.map((rows) => dotMapFrame(rows, map.palette, map.size));
	}
	const cache = new Map<string, Sprite>();
	return {
		name: map.name,
		custom: false,
		timings: DOTMAP_TIMINGS,
		render(pose, scale) {
			const frames = states[pose.state];
			const index = Math.min(Math.max(pose.frame, 0), frames.length - 1);
			const key = `${pose.state}:${index}:${scale}`;
			let sprite = cache.get(key);
			if (!sprite) {
				// A grid of any size is shown at the size the 24 px grid would have.
				sprite = scaleNearest(frames[index]!, Math.max(1, Math.round((scale * DOT_GRID) / map.size)));
				cache.set(key, sprite);
			}
			return { sprite, lift: 0 };
		},
	};
}

const BUILTIN_MAPS: Record<(typeof BUILTIN_NAMES)[number], DotMap> = { kidori, bun, boxbot, jelly };
const builtinCache = new Map<string, Character>();

export function isBuiltinName(name: string): name is (typeof BUILTIN_NAMES)[number] {
	return (BUILTIN_NAMES as readonly string[]).includes(name);
}

export function builtinCharacter(name: string): Character {
	const key = isBuiltinName(name) ? name : DEFAULT_CHARACTER;
	let character = builtinCache.get(key);
	if (!character) {
		character = loadDotMap(BUILTIN_MAPS[key]);
		builtinCache.set(key, character);
	}
	return character;
}

// ---- Custom images ----

// Lift as a fraction of the jump room, and vertical scale, per frame. Only custom images use them.
const JUMP_LIFT = [0.5, 1, 0.75, 0.3];
const BOB_LIFT = [0, 0.35];
const COLLAPSE_SQUASH = [0.75, 0.5, 0.5];
/** A still image that dances gets this two-step bob. */
const BOB_DELAYS = [250, 250];

export type CustomFrames = { frames: Sprite[]; delays: number[] };

/**
 * Idle shows the first frame, dance plays the animation (a still image bobs), jump lifts the whole image and
 * lowers it again, collapse flattens it and holds.
 */
export function customCharacter(name: string, source: CustomFrames): Character {
	const { frames, delays } = source;
	if (frames.length === 0) throw new Error("no frames");
	const animated = frames.length > 1;
	const timings: Timings = {
		idle: { delays: [Number.POSITIVE_INFINITY], loop: false },
		dance: { delays: animated ? delays : BOB_DELAYS, loop: true },
		jump: DOTMAP_TIMINGS.jump,
		collapse: DOTMAP_TIMINGS.collapse,
	};
	const fitted = new Map<string, Sprite>();
	const fit = (index: number, scale: number): Sprite => {
		const key = `${index}:${scale}`;
		let sprite = fitted.get(key);
		if (!sprite) {
			sprite = fitWithin(frames[index]!, CUSTOM_FIT * scale, CUSTOM_FIT * scale);
			fitted.set(key, sprite);
		}
		return sprite;
	};
	return {
		name,
		custom: true,
		timings,
		render(pose, scale) {
			const room = (DOT_GRID - CUSTOM_FIT) * scale;
			switch (pose.state) {
				case "dance": {
					const lift = animated ? 0 : (BOB_LIFT[pose.frame] ?? 0) * room;
					return { sprite: fit(animated ? pose.frame % frames.length : 0, scale), lift };
				}
				case "jump":
					return { sprite: fit(0, scale), lift: (JUMP_LIFT[pose.frame] ?? 0) * room };
				case "collapse":
					return { sprite: squashHeight(fit(0, scale), COLLAPSE_SQUASH[pose.frame] ?? 0.5), lift: 0 };
				default:
					return { sprite: fit(0, scale), lift: 0 };
			}
		},
	};
}
