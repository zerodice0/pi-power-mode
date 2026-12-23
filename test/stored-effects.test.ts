import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import { CharacterClips } from "../character-clip.ts";
import { CharacterController } from "../character-controller.ts";
import { builtinCharacter } from "../character.ts";
import { drawDotImage, type DotCursor } from "../dots.ts";
import { characterLayout } from "../layout.ts";
import { advance as stepParticles, burst as spawnParticles, FRAME_MS, type Particle } from "../particles.ts";
import { type Screen, StoredEffects } from "../stored-effects.ts";

const CELL = { widthPx: 9, heightPx: 18 };
const WIDTH = 80;
const INTERVAL = 50;
const CHARACTER_SLOT = 1;

type Picture = { width: number; height: number; frames: number; loop?: boolean; starts: number; since: number; gap: number; payload: string };
type Placement = {
	id: number; slot: number; row: number; col: number; cols: number; rows: number;
	x: number; y: number; w: number; h: number; parent?: string;
};

class Terminal {
	readonly pictures = new Map<number, Picture>();
	readonly placements = new Map<string, Placement>();
	readonly childrenShown = new Set<number>();
	readonly childrenShownInFrame = new Set<number>();
	private receiving: Picture | undefined;
	private readonly removedPictures = new Set<number>();
	private rows: readonly string[] = [];
	private readonly now: () => number;
	constructor(now: () => number) { this.now = now; }

	frame(rows: readonly string[]): void {
		for (let row = 0; row < rows.length; row++) if (rows[row] !== this.rows[row]) this.apply(rows[row]!, row);
		this.rows = rows;
	}

	clear(): void {
		this.apply("\x1b_Ga=d,d=A;\x1b\\");
		this.rows = [];
	}

	apply(text: string, row = 0, fromFrame = false): void {
		let col = 0, savedRow = row, savedCol = 0;
		for (const match of text.matchAll(/\x1b([78])|\x1b\[(\d+)([GAB])|\x1b_G([^;]*);([^\x1b]*)\x1b\\|\x1b\[(\d+);(\d+)H/g)) {
			if (match[1] === "7") { savedRow = row; savedCol = col; continue; }
			if (match[1] === "8") { row = savedRow; col = savedCol; continue; }
			if (match[2] !== undefined) {
				const count = Number(match[2]);
				if (match[3] === "G") col = count - 1;
				else row += match[3] === "A" ? -count : count;
				continue;
			}
			if (match[6] !== undefined) {
				row = Number(match[6]) - 1;
				col = Number(match[7]) - 1;
				continue;
			}
			const fields = new Map(match[4]!.split(",").map(field => field.split("=") as [string, string]));
			const num = (key: string, fallback = 0) => Number(fields.get(key) ?? fallback);
			const id = num("i"), slot = num("p");
			const key = `${id}:${slot}`;
			switch (fields.get("a")) {
				case "t": {
					const png = Buffer.from(match[5]!, "base64");
					assert(!this.pictures.has(id), "retransmitting an image can delete its child placements");
					const picture = { width: png.readUInt32BE(16), height: png.readUInt32BE(20), frames: 1, starts: 0,
						since: 0, gap: INTERVAL, payload: match[5]! };
					this.pictures.set(id, picture);
					this.receiving = num("m") ? picture : undefined;
					break;
				}
				case "f":
					if (id) this.pictures.get(id)!.frames++;
					break;
				case "a":
					if (num("s") === 3) {
						const picture = this.pictures.get(id)!;
						picture.loop = num("v") === 1;
						picture.since = this.now();
						picture.starts++;
					} else if (fields.has("z")) this.pictures.get(id)!.gap = num("z");
					break;
				case "p": {
					const picture = this.pictures.get(id);
					if (!picture && this.removedPictures.has(id)) break; // A stale root from an invalidated host frame.
					assert(picture, `placement of unregistered image ${id}`);
					const parent = fields.has("P") ? `${num("P")}:${num("Q")}` : undefined;
					const anchor = parent ? this.placements.get(parent) : undefined;
					assert(!parent || anchor, `missing parent ${parent}`);
					const placement = {
						id, slot, row: anchor ? anchor.row + num("V") : row, col: anchor ? anchor.col + num("H") : col,
						cols: num("c"), rows: num("r"), x: num("x"), y: num("y"),
						w: num("w", picture.width), h: num("h", picture.height), parent,
					};
					assert(placement.x >= 0 && placement.x + placement.w <= picture.width);
					assert(placement.y >= 0 && placement.y + placement.h <= picture.height);
					const previous = this.placements.get(key);
					if (previous && !parent) {
						for (const child of this.placements.values()) if (child.parent === key) {
							child.col += placement.col - previous.col;
							child.row += placement.row - previous.row;
						}
					}
					this.placements.set(key, placement);
					if (parent && slot !== CHARACTER_SLOT) {
						this.childrenShown.add(slot);
						if (fromFrame) this.childrenShownInFrame.add(slot);
					}
					break;
				}
				case undefined:
					if (this.receiving) this.receiving.payload += match[5]!;
					if (!num("m")) this.receiving = undefined;
					break;
				case "d":
					if (fields.get("d") === "A") {
						this.pictures.clear();
						this.placements.clear();
					} else if (fields.get("d") === "I") {
						this.removedPictures.add(id);
						this.pictures.delete(id);
						for (const [candidate, placed] of this.placements) if (placed.id === id) this.remove(candidate);
					} else this.remove(key);
					break;
			}
		}
	}

	private remove(key: string): void {
		this.placements.delete(key);
		for (const [child, placed] of this.placements) if (placed.parent === key) this.remove(child);
	}

	visible(): Placement[] {
		return [...this.placements.values()].filter(p => {
			const picture = this.pictures.get(p.id)!;
			return picture.width !== 1 && (p.slot === CHARACTER_SLOT || picture.frames === 1 ||
				this.now() - picture.since < (picture.frames - 1) * picture.gap);
		});
	}
}

function rig(mode: "animate" | "crop", interval = INTERVAL) {
	const terminal = new Terminal(() => time), alternate = new Terminal(() => time);
	const writes: string[] = [];
	const timers = new Map<() => void, number>();
	const recovered: Particle[] = [];
	let screen: Screen = "main";
	let time = 0, repaints = 0, scheduled = 0, deferred = false;
	let onDrain: (() => void) | undefined;
	const character = builtinCharacter("kidori");
	const controller = new CharacterController(character, () => time);
	const clips = new CharacterClips(character, characterLayout(CELL));
	const effects = new StoredEffects({
		mode, controller, interval, now: () => time,
		write(text) { writes.push(text); (screen === "main" ? terminal : alternate).apply(text); },
		repaint() { repaints++; },
		restoreParticles(particles) { recovered.push(...particles); },
		deferOutput(callback) {
			if (!deferred) return false;
			assert.equal(typeof callback, "function");
			assert.equal(onDrain, undefined);
			onDrain = callback;
			return true;
		},
		schedule(callback, ms) {
			scheduled++;
			timers.set(callback, time + ms);
			return () => { timers.delete(callback); };
		},
	});
	function advance(ms: number) {
		const end = time + ms;
		for (;;) {
			let call: (() => void) | undefined;
			let first = end;
			for (const [callback, due] of timers) if (due <= first) [call, first] = [callback, due];
			if (!call) break;
			time = first;
			timers.delete(call);
			call();
		}
		time = end;
	}
	function present(rows: string[], target: Screen = "main", clear = false) {
		screen = target;
		const device = screen === "main" ? terminal : alternate;
		if (clear) device.clear();
		const normalized = rows.map(row => row ? row + "\x1b[0m" : row);
		const commands = effects.takeFrame(screen, normalized);
		device.apply(commands, 0, true);
		device.frame(normalized);
		return commands;
	}
	function paint({
		cursor = { col: 16, row: 2, width: 1 }, bottom = 7, edited = false, dropped = false, showCharacter = true,
		inline = false, text = "editor text", cell = CELL,
	}: { cursor?: DotCursor; bottom?: number; edited?: boolean; dropped?: boolean; showCharacter?: boolean; inline?: boolean; text?: string; cell?: typeof CELL } = {}) {
		assert(effects.trusted(time));
		const rows = Array<string>(bottom + 1).fill("");
		rows[cursor.row] = text;
		if (edited) effects.typed();
		if (showCharacter) {
			const fit = clips.fit(cursor.col, cursor.width, WIDTH)!;
			effects.characterRow(clips, fit, cursor.col + fit.dx, time);
		} else effects.hideCharacter(false);
		effects.drawBurst(rows, cursor, WIDTH, bottom, cell.widthPx, cell.heightPx, time, edited, inline ? cursor.row : 0);
		if (!dropped) present(rows);
		return rows;
	}
	return {
		terminal, alternate, timers, writes, effects, controller, advance, paint, present, recovered,
		defer(value: boolean) {
			deferred = value;
			if (!value && onDrain) {
				const resume = onDrain;
				onDrain = undefined;
				resume();
			}
		},
		get repaints() { return repaints; }, get scheduled() { return scheduled; },
	};
}

function seedParticles(t: TestContext) {
	let seed = 17;
	t.mock.method(Math, "random", () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 0x100000000;
	});
}

for (const mode of ["animate", "crop"] as const) {
	test(`${mode} clips a burst at the composer and screen edges`, t => {
		seedParticles(t);
		const h = rig(mode);
		h.advance(300);
		h.paint({ cursor: { col: 0, row: 0, width: 1 }, bottom: 2, edited: true, showCharacter: false });
		const [left] = h.terminal.visible();
		if (mode === "animate") {
			assert(left);
			assert.equal(left.col, 0);
			assert.equal(left.row, 0);
			assert(left.x > 0);
			assert(left.y > 0);
			assert(left.rows <= 3);
		} else {
			// Picture zero is entirely outside the viewport or masked by the caret.
			const [anchor] = h.terminal.placements.values();
			assert.equal(anchor?.col, 0);
			assert.equal(anchor?.row, 0);
			assert.equal(left, undefined);
		}
		h.paint({ cursor: { col: WIDTH - 2, row: 28, width: 2 }, bottom: 28, edited: true, showCharacter: false });
		const right = h.terminal.visible().find(p => p.row > 10)!;
		assert(right.col + right.cols <= WIDTH);
		assert(right.row + right.rows <= 29);
		assert.equal(right.w, right.cols * CELL.widthPx);
		assert.equal(right.h, right.rows * CELL.heightPx);
		assert(right.row <= 28);
		const clean = h.paint({ cursor: { col: WIDTH - 2, row: 28, width: 2 }, bottom: 28, showCharacter: false });
		assert.equal(clean.filter(row => row.includes("\x1b_G")).length, 1);
		h.effects.detach();
		assert.equal(h.terminal.pictures.size, 0);
		assert.equal(h.terminal.placements.size, 0);
		assert.equal(h.timers.size, 0);
	});
}

for (const mode of ["animate", "crop"] as const) {
	test(`${mode} uploads prepared pictures again after a rebuild without drawing new ones`, t => {
		seedParticles(t);
		const h = rig(mode);
		let steps = 0;
		while (h.effects.prepare(CELL.widthPx, CELL.heightPx)) assert(++steps < 100, "preparing must end");
		const seen = () => {
			for (let i = 0; i < 600; i++) {
				h.paint({ edited: true, showCharacter: false });
				h.advance(80);
			}
			return new Map([...h.terminal.pictures].filter(([, p]) => p.width > 1).map(([id, p]) => [id, p.payload]));
		};
		h.advance(300);
		const before = seen();
		h.effects.invalidate();
		h.advance(300);
		const after = seen();
		assert.equal(before.size, steps, "every picture was used");
		for (const id of after.keys()) assert(!before.has(id), "a rebuilt terminal needs new image ids");
		assert.deepEqual(new Set(after.values()), new Set(before.values()));
	});
}

test("crop starts the tick grid at paint rather than a delayed frame write", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	const pending = h.paint({ edited: true, showCharacter: false, dropped: true });
	h.advance(16);
	assert.deepEqual(h.writes, []);
	h.present(pending);
	assert.equal(h.terminal.visible().length, 1);
	h.advance(INTERVAL - 17);
	assert.deepEqual(h.writes, []);
	h.advance(1);
	assert.equal(h.writes.length, 1);
});

test("crop bounds overlapping slots and skips a backed-up tick", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	for (let i = 0; i < 30; i++) h.paint({ cursor: { col: 15 + i, row: 8, width: 1 + i % 2 }, bottom: 12, edited: true, showCharacter: false });
	assert.equal(h.terminal.pictures.size, 2, "both caret widths share the spawn sheet");
	assert.equal(h.terminal.visible().length, 24);
	assert.equal(new Set(h.terminal.visible().map(p => p.slot)).size, 24);
	assert.equal(new Set(h.terminal.visible().map(p => p.parent)).size, 1);
	assert.equal(h.timers.size, 1);
	h.writes.length = 0;
	h.defer(true);
	h.advance(2 * INTERVAL + 20);
	assert.deepEqual(h.writes, []);
	assert.equal(h.timers.size, 0);
	h.defer(false);
	assert.equal(h.writes.length, 1);
	assert.match(h.writes[0]!, /^\x1b\[\?2026h.*\x1b\[\?2026l$/);
	assert.equal(h.terminal.pictures.size, 3, "both widths advance into the same cold body page");
	const parts = h.terminal.visible();
	assert(parts.length >= 24);
	assert.equal(new Set(parts.map(p => p.slot)).size, parts.length);
	assert(h.terminal.visible().every(p => p.row < 8));
	h.advance(INTERVAL - 21);
	assert.equal(h.writes.length, 1);
	h.advance(1);
	assert.equal(h.writes.length, 2, "resuming output does not move the next tick off its original grid");
	h.advance(1000);
	assert.equal(h.terminal.visible().length, 0);
	assert.equal(h.repaints, 0);
	assert.equal(h.timers.size, 0);
	const writes = h.writes.length;
	h.advance(1000);
	assert.equal(h.writes.length, writes);
});

test("animate keeps the current character through dropped state and caret changes", () => {
	const h = rig("animate");
	h.advance(300);
	h.paint();
	const [idle] = h.terminal.visible();
	assert(idle);
	h.controller.setWorking(true);
	assert.equal(h.repaints, 1);
	h.paint({ dropped: true });
	h.advance(250);
	h.controller.jump();
	h.paint({ cursor: { col: 0, row: 2, width: 2 }, dropped: true });
	h.controller.collapse();
	h.paint({ cursor: { col: 2, row: 2, width: 2 } });
	const [collapse] = h.terminal.visible();
	assert.equal(h.terminal.visible().length, 1);
	assert.notEqual(collapse?.id, idle.id);
	assert.equal(h.terminal.pictures.get(collapse!.id)?.starts, 1);
	assert.equal(h.terminal.pictures.get(collapse!.id)?.loop, false);
	h.advance(2000);
	h.paint();
	const [dance] = h.terminal.visible();
	assert.equal(h.terminal.visible().length, 1);
	assert.equal(h.terminal.pictures.get(dance!.id)?.loop, true);
	h.controller.setWorking(false);
	h.paint();
	assert.deepEqual(h.terminal.visible().map(p => p.id), [idle.id]);
	assert.equal(h.timers.size, 0);
	h.effects.detach();
	assert.equal(h.terminal.pictures.size, 0);
	assert.equal(h.terminal.placements.size, 0);
});

test("crop animates a character already dancing in the first composer frame", () => {
	const h = rig("crop");
	h.advance(300);
	h.controller.setWorking(true);
	h.paint();
	const [first] = h.terminal.visible();
	h.advance(250);
	assert.equal(h.terminal.visible()[0]?.y, first!.y + first!.h);
	assert.equal(h.writes.length, 1);
});

test("crop first-use states upload in frames, while their pose steps only write the child", () => {
	const h = rig("crop");
	h.advance(300);
	h.paint();
	const [idle] = h.terminal.visible();
	assert(idle?.parent?.endsWith(`:${CHARACTER_SLOT}`));
	h.writes.length = 0;
	h.advance(1000);
	assert.deepEqual(h.writes, []);
	assert.equal(h.timers.size, 0);
	h.controller.setWorking(true);
	assert.equal(h.repaints, 1);
	assert.deepEqual(h.writes, []);
	h.paint();
	const [dance] = h.terminal.visible();
	assert.notEqual(dance?.id, idle.id);
	assert.equal(h.terminal.visible().length, 1);
	h.advance(250);
	assert.equal(h.writes.length, 1);
	assert.equal(h.terminal.visible()[0]?.y, dance!.h);
	h.controller.setWorking(false);
	assert.deepEqual(h.terminal.visible().map(p => p.id), [idle.id]);
	h.paint();
	h.controller.jump();
	h.paint();
	const [jump] = h.terminal.visible();
	assert.notEqual(jump?.id, idle.id);
	h.advance(110);
	assert.equal(h.terminal.visible()[0]?.y, jump!.h);
	h.controller.collapse();
	h.paint();
	assert.notEqual(h.terminal.visible()[0]?.id, jump?.id);
	h.advance(2000);
	assert.deepEqual(h.terminal.visible().map(p => p.id), [idle.id]);
	assert.equal(h.timers.size, 0);
});

test("crop responds to character events before the next burst tick", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	h.controller.jump();
	h.paint();
	h.advance(430);
	h.paint({ edited: true });
	const pending = h.paint({ cursor: { col: 23, row: 2, width: 1 }, dropped: true });
	h.writes.length = 0;
	h.controller.jump();
	assert.equal(h.writes.length, 1);
	const isCharacter = (p: Placement) => p.slot === CHARACTER_SLOT;
	const [jump] = h.terminal.visible().filter(isCharacter);
	assert(jump);
	assert(h.writes[0]!.includes(",p=1,"));
	assert.match(h.writes[0]!, /,Q=1[;,]/);
	h.advance(INTERVAL);
	assert.equal(h.writes.length, 2);
	assert.doesNotMatch(h.writes[1]!, /,p=1[;,]/);
	h.present(pending);
	assert.equal(h.terminal.visible().filter(isCharacter).length, 1);
	h.advance(2 * INTERVAL);
	assert.deepEqual(h.terminal.visible().filter(isCharacter).map(p => p.id), [jump.id]);
	assert.equal(h.repaints, 1); // The first idle atlas had not been uploaded.
});

test("animate typing reuses stored pictures and does not write, repaint or re-arm per key", t => {
	seedParticles(t);
	const h = rig("animate");
	h.advance(300);
	h.paint();
	for (let i = 0; i < 400; i++) h.paint({ cursor: { col: 10 + i % 25, row: 2, width: 1 }, edited: true });
	const scheduled = h.scheduled;
	h.writes.length = 0;
	for (let i = 0; i < 40; i++) {
		h.advance(25);
		h.paint({ cursor: { col: 25 + i, row: 2, width: 1 }, edited: true });
	}
	assert.deepEqual(h.writes, []);
	assert.equal(h.repaints, 0);
	assert.equal(h.scheduled - scheduled, 1);
	assert.equal(h.timers.size, 1);
	h.advance(700);
	assert.equal(h.repaints, 0);
	assert.equal(h.timers.size, 0);
	assert.equal(h.writes.length, 1); // Switching to the already stored idle character.
});

for (const mode of ["animate", "crop"] as const) {
	test(`${mode} does not start newer bursts when the writer presents an older draft`, t => {
		seedParticles(t);
		const h = rig(mode);
		h.advance(300);
		const old = h.paint({ text: "original draft", showCharacter: false });
		const next = h.paint({ text: "a newer draft", edited: true, showCharacter: false, dropped: true });
		assert.doesNotMatch(h.present(old), /s=3|,P=/, "uploads may go ahead, but nothing starts or appears");
		assert.equal(h.terminal.visible().length, 0);
		assert.notEqual(h.present(next), "");
		assert.equal(h.terminal.visible().length, 1);
	});

	test(`${mode} repeats an edit placement across two composer paints in the same turn`, t => {
		seedParticles(t);
		const h = rig(mode);
		h.advance(300);
		const first = h.paint({ edited: true, showCharacter: false, dropped: true });
		const second = h.paint({ showCharacter: false });
		assert.deepEqual(first, second);
		assert.equal(h.terminal.visible().length, 1);
		assert.equal(h.terminal.pictures.size, 2);
	});

	test(`${mode} cannot resurrect a finished burst when its old row is moved`, t => {
		seedParticles(t);
		const h = rig(mode);
		h.advance(300);
		h.paint();
		const rows = h.paint({ edited: true });
		h.advance(750);
		assert.equal(h.timers.size, 0);
		assert.equal(h.repaints, 0);
		assert(h.terminal.childrenShown.size > 0);
		assert.equal(h.present(["committed history", ...rows]), "");
		assert.deepEqual(h.terminal.visible().map(p => p.slot), [CHARACTER_SLOT]);
	});
}

test("a terminal-played burst needs no repaint or timer when the character is hidden", t => {
	seedParticles(t);
	const h = rig("animate");
	h.advance(300);
	h.paint({ edited: true, showCharacter: false });
	assert.equal(h.terminal.visible().length, 1);
	h.advance(1000);
	assert.equal(h.repaints, 0);
	assert.equal(h.scheduled, 0);
	assert.deepEqual(h.writes, []);
});

test("a picker does not receive pending assets and returning restores active particles", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	h.paint({ edited: true });
	const previous = h.terminal.pictures.size;
	h.writes.length = 0;
	const pending = h.paint({ cursor: { col: 16, row: 2, width: 2 }, edited: true, dropped: true, showCharacter: false });
	assert.equal(h.terminal.pictures.size, previous);
	assert.equal(h.present(["picker"], "alternate"), "");
	h.advance(200);
	assert.equal(h.writes.length, 0);
	assert.equal(h.alternate.pictures.size, 0);
	assert.doesNotMatch(h.present(pending), /\x1b_Ga=t,/);
	assert(h.recovered.length > 6, "a running and an unconfirmed burst survive the overlay");
	assert.equal(h.repaints, 1);
	assert.equal(h.terminal.placements.size, 0);
	assert.equal(h.terminal.pictures.size, 0);
});

test("a covered caret row delays the burst but not the root placement", t => {
	seedParticles(t);
	const h = rig("animate");
	h.advance(300);
	const rows = h.paint({ edited: true, dropped: true });
	const covered = rows.map((row, i) => i ? "overlay" : row);
	h.present(["history", "history", ...covered]);
	assert.equal(h.terminal.visible().length, 0);
	const [root] = h.terminal.placements.values();
	assert.equal(root!.row, 2);
	h.present(["history", "history", ...rows]);
	assert(h.terminal.visible().length > 0);
	assert.equal(root!.row, 2, "the unchanged root row is not sent again");
	assert.equal(h.terminal.placements.get(`${root!.id}:${root!.slot}`)!.row, 2);
});

test("an alternate screen showing the composer becomes the owner after the trust window", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	h.paint({ edited: true });
	const fallback = ["draft"];
	h.effects.markFallback(fallback, 0);
	assert.equal(h.present(fallback, "alternate"), "");
	assert(h.recovered.length > 0);
	h.advance(300);
	const rows = h.paint({ edited: true, dropped: true });
	assert.match(h.present(rows, "alternate"), /a=t,/);
	assert(h.alternate.visible().length > 0);
	assert.doesNotMatch(h.present(fallback, "main"), /a=t,/);
	assert.equal(h.terminal.visible().length, 0, "returning cleans the retired scene on its own screen");
});

for (const mode of ["animate", "crop"] as const) {
	test(`${mode} preserves current poses and full burst lifetimes while history streams`, t => {
		t.mock.method(Math, "random", () => 0.47);
		const moving = rig(mode), fixed = rig(mode);
		const renderers = [moving, fixed] as const;
		const cursor = { col: 27, row: 8, width: 1 };
		for (const h of renderers) {
			h.advance(300);
			h.controller.setWorking(true);
		}
		const history: string[] = [];
		const last: string[][] = [[], []];
		let now = 0, key = 0, line = 0;
		while (now <= 1100) {
			const keyAt = key < 6 ? Math.round(key * 1000 / 12) : Infinity;
			const lineAt = line < 10 ? 50 * (line + 1) : Infinity;
			const target = Math.min(keyAt, lineAt, now + INTERVAL);
			for (const h of renderers) h.advance(target - now);
			now = target;
			if (now === lineAt) {
				history.push(`streamed line ${++line}`);
				assert.equal(moving.present([...history, ...last[0]!]), "", "moving the root must not send any child placement");
			}
			if (now === keyAt) {
				const text = `draft${"x".repeat(++key)}`;
				for (const [i, h] of renderers.entries()) {
					const rows = h.paint({ cursor, text, bottom: 19, edited: true, dropped: true });
					last[i] = rows;
					h.present(i === 0 ? [...history, ...rows] : rows);
				}
			}
			const state = (h: typeof moving, shift: number) => h.terminal.visible().map(p => ({
				slot: p.slot, row: p.row - shift, col: p.col, crop: p.y,
				starts: h.terminal.pictures.get(p.id)!.starts,
			}));
			assert.deepEqual(state(moving, history.length), state(fixed, 0), `scene at ${now} ms`);
		}
		assert.equal(moving.terminal.childrenShownInFrame.size, 6);
		assert.deepEqual(moving.terminal.visible().map(p => p.slot), [CHARACTER_SLOT]);
	});

	test(`${mode} restores the current particles after resize rather than restarting the clip`, t => {
		t.mock.method(Math, "random", () => 0.74);
		const h = rig(mode);
		const cursor = { col: 32, row: 8, width: 1 };
		const expected: Particle[] = [];
		spawnParticles(expected, cursor.col, cursor.row);
		stepParticles(expected, 2 * INTERVAL);
		h.advance(300);
		h.paint({ cursor, edited: true });
		h.advance(2 * INTERVAL);
		h.effects.invalidate();
		assert.deepEqual(h.recovered, expected);
		const fallback = ["resized draft"];
		h.effects.markFallback(fallback, 0);
		h.present(fallback);
		assert.equal(h.terminal.visible().length, 0);
		assert(!h.effects.trusted(699));
		h.advance(300);
		h.paint({ cursor, edited: true, cell: { widthPx: 10, heightPx: 20 } });
		assert(h.terminal.visible().some(p => p.slot !== CHARACTER_SLOT));
		assert.equal(h.recovered.length, expected.length);
	});

	test(`${mode} anchors the same scene at the caret when the sky falls off screen`, () => {
		function run(inline: boolean) {
			const h = rig(mode);
			h.advance(300);
			h.paint({ edited: true, dropped: true, cursor: { col: 24, row: 8, width: 1 }, bottom: 19, inline });
			const rows = h.paint({ edited: true, dropped: true, cursor: { col: 30, row: 12, width: 1 }, bottom: 19, inline });
			const prefix = h.present(rows);
			// Character row 1 relative to the root in sky row 0 or caret row 12.
			assert.match(prefix, new RegExp(`a=p,i=\\d+,p=1,[^;]*,Q=1,H=\\d+,V=${inline ? -11 : 1};`));
			if (inline) {
				assert.equal(rows[0], "");
				assert.equal(rows[1], "");
				assert.match(rows[12]!, /\x1b8editor text$/);
			}
			const origins = h.terminal.visible().map(({ row, col, cols, rows: height }) => [row, col, cols, height]);
			return origins;
		}
		const original = Math.random;
		try {
			Math.random = () => 0.47;
			const separate = run(false);
			assert(separate.length >= 3);
			assert.deepEqual(run(true), separate);
		} finally {
			Math.random = original;
		}
	});

	for (const [rate, every] of [[30, 2], [60, 3]] as const) {
		test(`${mode} shows every burst at ${rate} keys/second with only every ${every}th paint written`, t => {
			seedParticles(t);
			const h = rig(mode);
			h.advance(300);
			const count = 30;
			let elapsed = 0;
			for (let i = 0; i < count; i++) {
				const next = Math.round(i * 1000 / rate);
				h.advance(next - elapsed);
				elapsed = next;
				h.paint({ edited: true, dropped: (i + 1) % every !== 0, showCharacter: false, bottom: 24,
					cursor: { col: 10 + i, row: 12, width: 1 } });
			}
			h.advance(750);
			if (mode === "crop") assert.equal(h.terminal.childrenShownInFrame.size, count);
			else {
				const starts = [...h.terminal.pictures.values()].reduce((sum, picture) => sum + picture.starts, 0);
				assert.equal(starts, count);
			}
		});
	}
}

for (const mode of ["animate", "crop"] as const) {
	test(`${mode} keeps at least as many live particles as repaint at 30 keys/s`, t => {
		// Four short-lived and two long-lived particles per burst leave 19 overlapping tails.
		let random = 0;
		t.mock.method(Math, "random", () => {
			const field = (random++ % 37) - 1; // One hue followed by six fields for each particle.
			return field >= 0 && field % 6 === 0 ? (field < 24 ? 0 : 0.99) : 0.75;
		});
		const h = rig(mode, FRAME_MS);
		h.advance(300);
		const cursor = { col: 32, row: 16, width: 1 };
		const reference: Particle[] = [];
		spawnParticles(reference, cursor.col, cursor.row);
		const life = reference.map(p => p.life);
		reference.length = 0;
		const born = new Map<number, number>();
		for (let tick = 0; tick < 42; tick++) {
			if (tick) {
				h.advance(FRAME_MS);
				stepParticles(reference, FRAME_MS);
			}
			if (tick < 24) {
				random = 0;
				spawnParticles(reference, cursor.col, cursor.row);
				random = -1;
				const previous = new Set(h.terminal.visible().map(p => p.slot));
				const writes = h.writes.length;
				h.paint({ edited: true, showCharacter: false, bottom: 31, cursor });
				assert.equal(h.writes.length, writes, "the first picture needs no later driver write");
				const added = h.terminal.visible().filter(p => !previous.has(p.slot));
				assert.equal(added.length, 1, "picture zero is present with the edit");
				born.set(added[0]!.slot, tick);
			}
			const actual = h.terminal.visible().reduce((sum, { slot }) => {
				const start = born.get(slot);
				if (start === undefined) return sum; // Count a burst once even when its picture has two parts.
				const age = tick - start;
				return sum + life.filter(ttl => age < ttl).length;
			}, 0);
			assert(actual >= reference.length, `tick ${tick}: ${actual} stored particles < ${reference.length} repaint particles`);
		}
	});
}

function rgba(png: Buffer): Buffer {
	const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
	const chunks: Buffer[] = [];
	for (let at = 8; at < png.length; ) {
		const length = png.readUInt32BE(at);
		if (png.toString("ascii", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
		at += length + 12;
	}
	const raw = inflateSync(Buffer.concat(chunks));
	const pixels = Buffer.alloc(width * height * 4);
	for (let y = 0; y < height; y++) {
		const at = y * (width * 4 + 1);
		assert.equal(raw[at], 0);
		raw.copy(pixels, y * width * 4, at + 1, at + 1 + width * 4);
	}
	return pixels;
}

test("crop follows every reference step even when the newest key lands just before a tick", t => {
	const rng = () => {
		let seed = 1273;
		return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
	};
	let sample = rng();
	const left = { col: 19, row: 15, width: 1 };
	const right = { col: 58, row: 15, width: 1 };
	const leftParticles: Particle[] = [], rightParticles: Particle[] = [];
	let selecting = false;
	t.mock.method(Math, "random", () => selecting ? (selecting = false, 0) : sample());
	spawnParticles(leftParticles, left.col, left.row);
	spawnParticles(rightParticles, right.col, right.row);
	sample = rng();
	const h = rig("crop");
	const colsPx = WIDTH * CELL.widthPx;
	const screen = Buffer.alloc(colsPx * CELL.heightPx * 26 * 4);
	const cache = new Map<number, Buffer>();
	function verify(reference: ReadonlyArray<readonly [Particle[], DotCursor]>) {
		const expected = Buffer.alloc(screen.length);
		screen.fill(0);
		for (const [particles, cursor] of reference) {
			const source = drawDotImage(particles, CELL.widthPx, CELL.heightPx, WIDTH, 26, cursor);
			if (!source) continue;
			const pixels = rgba(source.png);
			for (let y = 0; y < source.height; y++) {
				const src = y * source.width * 4;
				pixels.copy(expected, (y * colsPx + source.col * CELL.widthPx) * 4, src, src + source.width * 4);
			}
		}
		for (const place of h.terminal.visible()) {
			const picture = h.terminal.pictures.get(place.id)!;
			let pixels = cache.get(place.id);
			if (!pixels) cache.set(place.id, pixels = rgba(Buffer.from(picture.payload, "base64")));
			for (let y = 0; y < place.h; y++) {
				const src = ((place.y + y) * picture.width + place.x) * 4;
				const dest = ((place.row * CELL.heightPx + y) * colsPx + place.col * CELL.widthPx) * 4;
				pixels.copy(screen, dest, src, src + place.w * 4);
			}
		}
		assert(screen.equals(expected), "Every nontransparent pixel retains its reference position, size, RGB and alpha");
	}
	const strokes = [[leftParticles, left], [rightParticles, right]] as const;
	h.advance(300);
	selecting = true;
	h.paint({ edited: true, cursor: left, bottom: 25, showCharacter: false });
	verify([strokes[0]]);
	h.advance(INTERVAL - 1);
	selecting = true;
	h.paint({ edited: true, cursor: right, bottom: 25, showCharacter: false });
	verify(strokes);
	for (let elapsed = 1; leftParticles.length || rightParticles.length; elapsed = INTERVAL) {
		h.advance(elapsed);
		stepParticles(leftParticles, INTERVAL);
		stepParticles(rightParticles, INTERVAL);
		verify(strokes);
	}
});

test("crop fits the first key into the spawn sheet and retires those slots on the next tick", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	h.paint({ edited: true, showCharacter: false, cell: { widthPx: 8, heightPx: 18 } });
	const [spawn] = h.terminal.visible();
	assert(spawn);
	const transferred = [...h.terminal.pictures.values()].reduce((sum, picture) => sum + 4 * picture.width * picture.height, 0);
	assert(transferred <= 35_000, `key frame would transfer ${transferred} raw bytes`);
	h.advance(INTERVAL);
	assert(!h.terminal.visible().some(p => p.id === spawn.id));
	assert(h.terminal.visible().some(p => p.slot === spawn.slot), "a spawn slot is reused, not left behind");
	h.advance(750);
	assert.deepEqual(h.terminal.visible(), []);
});

test("a crop tick uploading body pictures cannot claim a dropped character upload", t => {
	seedParticles(t);
	const h = rig("crop");
	h.advance(300);
	h.paint({ edited: true });
	const [before] = h.terminal.visible().filter(p => p.slot === CHARACTER_SLOT);
	h.controller.jump();
	const pending = h.paint({ text: "jumping", dropped: true });
	h.advance(300);
	assert(h.writes.some(text => text.includes("a=t,")), "the cold body was uploaded while the host frame was held");
	assert.equal(h.terminal.visible().find(p => p.slot === CHARACTER_SLOT)?.id, before!.id);
	h.present(pending);
	assert.notEqual(h.terminal.visible().find(p => p.slot === CHARACTER_SLOT)?.id, before!.id);
});

test("a held clearing frame uploads fresh pictures after the global deletion", t => {
	seedParticles(t);
	const h = rig("animate");
	h.advance(300);
	h.paint();
	h.effects.invalidate();
	h.advance(350);
	const pending = h.paint({ edited: true, dropped: true });
	assert(h.writes.length === 0);
	h.present(pending, "main", true);
	assert.equal(h.terminal.visible().length, 2);
	assert.equal(h.terminal.pictures.size, 3);
});

test("invalidation during a burst cancels timers and uploads fresh images after the rebuild", t => {
	seedParticles(t);
	const h = rig("crop");
	assert(!h.effects.trusted(299));
	h.advance(300);
	h.paint({ edited: true });
	const ids = new Set(h.terminal.pictures.keys());
	assert.equal(h.timers.size, 1);
	h.effects.invalidate();
	assert.equal(h.repaints, 1);
	assert.equal(h.timers.size, 0);
	h.present([], "main", true);
	assert.equal(h.terminal.placements.size, 0);
	assert.equal(h.terminal.pictures.size, 0);
	h.advance(299);
	assert(!h.effects.trusted(599));
	const writes = h.writes.length;
	h.advance(1);
	assert(h.effects.trusted(600));
	assert.equal(h.writes.length, writes);
	h.paint({ edited: true });
	assert(h.terminal.pictures.size >= 3);
	assert([...h.terminal.pictures.keys()].every(id => !ids.has(id)));
	h.effects.pause();
	h.present([]);
	assert.equal(h.terminal.visible().length, 0);
	assert.equal(h.timers.size, 0);
	h.effects.detach();
	assert.equal(h.terminal.pictures.size, 0);
});
