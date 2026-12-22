import { encodePng, kittyImageSequence } from "./kitty.ts";
import type { CharacterLayout, Placement } from "./layout.ts";
import type { Pose } from "./motion.ts";
import { paste, type Sprite } from "./sprite.ts";

const CACHE_SIZE = 64;

/** Cache transmissions per image ID; moving to another terminal column doesn't change the PNG. */
export class CharacterImages {
	private readonly sequences = new Map<string, string>();
	private readonly id: number;
	private generation = -1;

	constructor(id: number) {
		this.id = id;
	}

	get(generation: number, pose: Pick<Pose, "state" | "frame">, layout: CharacterLayout, sprite: Sprite, placed: Placement): string {
		if (generation !== this.generation) {
			this.sequences.clear();
			this.generation = generation;
		}
		const { scale, cellW, cellH, imageHeight, imageRows } = layout;
		const { cols, x, y, imageWidth } = placed;
		const key = `${pose.state}:${pose.frame}:${scale}:${cellW}:${cellH}:${sprite.width}:${sprite.height}:${cols}:${x}:${y}`;
		const cached = this.sequences.get(key);
		if (cached !== undefined) return cached;
		const rgba = paste(imageWidth, imageHeight, sprite, x, y);
		const sequence = kittyImageSequence(encodePng(imageWidth, imageHeight, rgba), this.id, cols, imageRows);
		if (this.sequences.size >= CACHE_SIZE) this.sequences.delete(this.sequences.keys().next().value!);
		this.sequences.set(key, sequence);
		return sequence;
	}
}
