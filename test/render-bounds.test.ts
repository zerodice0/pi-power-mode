import assert from "node:assert/strict";
import { crc32, inflateSync } from "node:zlib";
import { test } from "node:test";
import { builtinCharacter } from "../character.ts";
import { CharacterController } from "../character-controller.ts";
import { DOT_SPAWN_LIFT, type DotCursor, type DotParticle, drawDotImage } from "../dots.ts";
import { MAX_PNG_PIXELS, encodePng } from "../kitty.ts";
import { MAX_CELL_PX, MIN_CELL_PX, characterLayout, ompDrawingCell, placeSprite, validCellSize } from "../layout.ts";

// ---- terminal-reported cell sizes ----

test("validCellSize keeps real cells and refuses sizes the terminal cannot mean", () => {
	assert.deepEqual(validCellSize({ widthPx: 9, heightPx: 18 }), { widthPx: 9, heightPx: 18 });
	assert.deepEqual(validCellSize({ widthPx: 8.6, heightPx: 17.5 }), { widthPx: 9, heightPx: 18 });
	assert.ok(validCellSize({ widthPx: MAX_CELL_PX, heightPx: MAX_CELL_PX }));
	assert.ok(validCellSize({ widthPx: MIN_CELL_PX, heightPx: MIN_CELL_PX }));
	for (const [widthPx, heightPx] of [[Number.NaN, 18], [9, Number.NaN], [Number.POSITIVE_INFINITY, 18], [9, -18], [0, 0], [9, 1e9], [1e9, 18], [0, 18], [9, MAX_CELL_PX + 1]] as const) {
		assert.equal(validCellSize({ widthPx, heightPx }), undefined, `${widthPx}x${heightPx}`);
	}
	assert.equal(validCellSize(undefined), undefined);
});

test("omp keeps Kidori compact at remote font sizes and with placeholder cell metrics", () => {
	const { sprite } = builtinCharacter("kidori").render({ state: "idle", frame: 0 }, 1);
	for (const cell of [undefined, { w: 1, h: 1 }, { w: 5, h: 12 }, { w: 9, h: 18 }, { w: 18, h: 36 }]) {
		const layout = characterLayout(ompDrawingCell(cell));
		const box = placeSprite(layout, sprite, 0, 0, 1, 117)!;
		assert.equal(layout.skyRows, 1);
		assert.ok(box.cols <= 4);
		const aspect = cell && cell.h > 1 ? cell.w / cell.h : 0.5;
		assert.ok(Math.abs((layout.cellH * aspect) / layout.cellW - 1) < 0.1);
	}
});

test("characterLayout stays small whatever size it is given", () => {
	for (const px of [Number.NaN, Number.POSITIVE_INFINITY, 1e12, -5, 0]) {
		const l = characterLayout({ widthPx: px, heightPx: px });
		assert.ok(l.scale >= 1 && l.scale <= Math.ceil(MAX_CELL_PX / 18), `scale for ${px}`);
		assert.ok(l.skyRows >= 1 && l.skyRows <= 24, `sky rows for ${px}`);
		assert.ok(l.imageHeight <= 25 * MAX_CELL_PX, `image height for ${px}`);
	}
});

function inflateScanlines(png: Buffer, width: number, height: number): Buffer {
	assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	assert.equal(png.readUInt32BE(8), 13);
	assert.equal(png.toString("ascii", 12, 16), "IHDR");
	assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
	assert.deepEqual([...png.subarray(24, 29)], [8, 6, 0, 0, 0]);
	assert.equal(png.readUInt32BE(29), crc32(png.subarray(12, 29)));
	assert.equal(png.toString("ascii", 37, 41), "IDAT");
	const end = 41 + png.readUInt32BE(33);
	assert.equal(png.readUInt32BE(end), crc32(png.subarray(37, end)));
	assert.deepEqual([...png.subarray(end + 4)], [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
	const stride = width * 4 + 1;
	const raw = inflateSync(png.subarray(41, end), { maxOutputLength: height * stride });
	assert.equal(raw.length, height * stride);
	return raw;
}

function assertScanlines(raw: Buffer, rgba: Uint8Array, width: number, height: number, label?: string): void {
	const stride = width * 4 + 1;
	const pixels = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
	for (let y = 0; y < height; y++) {
		assert.equal(raw[y * stride], 0, `${label ?? "image"} row ${y}: filter byte`);
		assert.deepEqual(raw.subarray(y * stride + 1, (y + 1) * stride), pixels.subarray(y * (stride - 1), (y + 1) * (stride - 1)), `${label ?? "image"} row ${y}`);
	}
}

// ---- dots ----

/** The dot drawing as it was before it moved to dots.ts: straight RGBA, one cell test per pixel. */
function referenceDots(particles: readonly DotParticle[], cw: number, ch: number, width: number, height: number, cursor: DotCursor) {
	const unit = ch / 18;
	const margin = 6 * unit;
	const dots: { cx: number; cy: number; size: number; rgb: [number, number, number]; a: number }[] = [];
	let minCol = Infinity;
	let maxCol = -Infinity;
	let maxRow = -Infinity;
	for (const p of particles) {
		const cx = (p.x + 0.5) * cw;
		const cy = (p.y + 0.5 - DOT_SPAWN_LIFT) * ch;
		const col = Math.floor(cx / cw);
		const row = Math.floor(cy / ch);
		if (row < 0 || row >= height || col < 0 || col >= width) continue;
		dots.push({ cx, cy, size: Math.max(2, Math.round(p.size * unit)), rgb: p.rgb, a: Math.round(255 * (0.35 + 0.65 * (p.life / p.maxLife))) });
		minCol = Math.min(minCol, Math.floor((cx - margin) / cw));
		maxCol = Math.max(maxCol, Math.floor((cx + margin) / cw));
		maxRow = Math.max(maxRow, Math.floor((cy + margin) / ch));
	}
	if (dots.length === 0) return undefined;
	const col0 = Math.max(0, minCol);
	const cols = Math.min(width - 1, maxCol) - col0 + 1;
	const rows = Math.min(height - 1, maxRow) + 1;
	if (cols < 1 || rows < 1) return undefined;
	const w = cols * cw;
	const h = rows * ch;
	const rgba = new Uint8Array(w * h * 4);
	const isCursorCell = (row: number, col: number) => row === cursor.row && col >= cursor.col && col < cursor.col + cursor.width;
	for (const d of dots) {
		const x0 = Math.round(d.cx - d.size / 2);
		const y0 = Math.round(d.cy - d.size / 2);
		for (let y = y0; y < y0 + d.size; y++) {
			for (let x = x0; x < x0 + d.size; x++) {
				const ix = x - col0 * cw;
				if (ix < 0 || ix >= w || y < 0 || y >= h) continue;
				if (isCursorCell(Math.floor(y / ch), Math.floor(x / cw))) continue;
				if (d.size >= 3 && (x === x0 || x === x0 + d.size - 1) && (y === y0 || y === y0 + d.size - 1)) continue;
				const o = (y * w + ix) * 4;
				rgba[o] = d.rgb[0];
				rgba[o + 1] = d.rgb[1];
				rgba[o + 2] = d.rgb[2];
				rgba[o + 3] = Math.max(rgba[o + 3]!, d.a);
			}
		}
	}
	return { col: col0, cols, rows, w, h, rgba };
}

function scatter(count: number, seed: number, cols: number, rows: number): DotParticle[] {
	let s = seed;
	const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	return Array.from({ length: count }, () => {
		const maxLife = 10 + Math.floor(rnd() * 10);
		return {
			x: rnd() * (cols + 6) - 3,
			y: rnd() * (rows + 6) - 3,
			size: 3 + Math.floor(rnd() * 4),
			rgb: [Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)] as [number, number, number],
			life: 1 + rnd() * (maxLife - 1),
			maxLife,
		};
	});
}

function assertDotPixels(particles: readonly DotParticle[], cw: number, ch: number, cols: number, rows: number, cursor: DotCursor, label?: string): void {
	const want = referenceDots(particles, cw, ch, cols, rows, cursor)!;
	const got = drawDotImage(particles, cw, ch, cols, rows, cursor)!;
	assert.ok(want && got);
	assert.deepEqual([got.col, got.cols, got.rows, got.width, got.height], [want.col, want.cols, want.rows, want.w, want.h]);
	assertScanlines(inflateScanlines(got.png, got.width, got.height), want.rgba, want.w, want.h, label);
}

test("drawDotImage draws the same pixels as the earlier RGBA drawing", () => {
	for (const [cw, ch] of [[9, 18], [18, 36], [7, 14], [10, 21]] as const) {
		for (let seed = 1; seed <= 20; seed++) {
			const particles = scatter(80, seed, 80, 24);
			const cursor = { row: 10, col: 30, width: seed % 2 ? 1 : 2 };
			assertDotPixels(particles, cw, ch, 80, 24, cursor, `${cw}x${ch} seed ${seed}`);
		}
	}
});

const particle = (x: number, y: number): DotParticle => ({ x, y, size: 6, rgb: [255, 0, 0], life: 10, maxLife: 10 });

test("drawDotImage keeps the newest color and highest alpha across heavy overlaps", () => {
	const particles = scatter(80, 27, 1, 1).map((p) => ({ ...p, x: 33.5 + p.x / 100, y: 3.1 + p.y / 100 }));
	assertDotPixels(particles, 9, 18, 80, 24, { row: 3, col: 34, width: 1 });
});

test("drawDotImage never paints the cursor cell and skips particles at impossible positions", () => {
	const cursor = { row: 5, col: 20, width: 1 };
	const img = drawDotImage([particle(20, 5), ...[Number.NaN, Number.POSITIVE_INFINITY, 1e300, -1e300].map((x) => particle(x, 3))], 9, 18, 80, 24, cursor)!;
	assert.ok(img);
	const want = referenceDots([particle(20, 5)], 9, 18, 80, 24, cursor)!;
	assertScanlines(inflateScanlines(img.png, img.width, img.height), want.rgba, want.w, want.h);
	assert.equal(drawDotImage([particle(Number.NaN, 3)], 9, 18, 80, 24, cursor), undefined);
});

test("drawDotImage preserves a one-pixel gap where the cursor splits dots", () => {
	const particles: DotParticle[] = [particle(10, 1.1), { ...particle(11, 1.14), rgb: [1, 2, 3], life: 1 }];
	assertDotPixels(particles, 1, 18, 40, 5, { row: 1, col: 10, width: 1 });
});

test("drawDotImage handles rows wider than the deflate window and 256px cells", () => {
	const particles = [particle(0, 0), particle(33, 0)];
	assertDotPixels(particles, 256, 256, 34, 1, { row: 1, col: 0, width: 1 });
});

test("drawDotImage encodes a transparent frame when the cursor masks every dot", () => {
	assertDotPixels([particle(0, 0)], 256, 256, 1, 1, { row: 0, col: 0, width: 1 });
});

test("drawDotImage preserves pixels and checksums around a near-limit empty region", () => {
	const particles = [particle(1, 1), particle(99, 101)];
	assertDotPixels(particles, 20, 20, 100, 103, { row: 0, col: 0, width: 1 });
});

test("drawDotImage refuses an image over the pixel budget before allocating it", () => {
	// Particles spread over a wide screen at the largest cells would need an image of hundreds of megabytes.
	const wide: DotParticle[] = [0, 199].map((x) => ({ x, y: 59, size: 6, rgb: [1, 2, 3], life: 10, maxLife: 10 }));
	const before = process.memoryUsage().arrayBuffers;
	assert.equal(drawDotImage(wide, MAX_CELL_PX, MAX_CELL_PX, 200, 60, { row: 0, col: 0, width: 1 }), undefined);
	assert.ok(process.memoryUsage().arrayBuffers - before < 1024 * 1024, "nothing large was allocated");
	// The same layout on a normal cell is drawn.
	assert.ok(drawDotImage([{ ...wide[0]!, y: 3 }], 9, 18, 200, 60, { row: 0, col: 0, width: 1 }));
});

// ---- PNG encoder ----

test("encodePng refuses sizes that are not whole, positive and within the pixel budget", () => {
	for (const [w, h] of [[0, 1], [1, 0], [-1, 1], [1.5, 1], [Number.NaN, 1], [Number.POSITIVE_INFINITY, 1], [1 << 20, 1 << 20], [MAX_PNG_PIXELS + 1, 1]] as const) {
		assert.throws(() => encodePng(w, h, new Uint8Array(4)), RangeError, `${w}x${h}`);
	}
	assert.throws(() => encodePng(2, 2, new Uint8Array(4)), RangeError, "data shorter than the size");
	assert.throws(() => encodePng(2, 2, new Uint8Array(20)), RangeError, "data longer than the size");
});

test("encodePng output inflates to the scanlines of the pixels", () => {
	const rgba = Uint8Array.from({ length: 3 * 2 * 4 }, (_, i) => i * 7);
	const png = encodePng(3, 2, rgba);
	assertScanlines(inflateScanlines(png, 3, 2), rgba, 3, 2);
});

// ---- the animation timer ----

test("renders at the same pose keep one timer and a pose change sets a new one", () => {
	const realSetTimeout = globalThis.setTimeout;
	let sets = 0;
	const timers: ReturnType<typeof setTimeout>[] = [];
	globalThis.setTimeout = ((fn: () => void, ms?: number) => {
		sets++;
		const t = realSetTimeout(fn, ms);
		timers.push(t);
		return t;
	}) as typeof setTimeout;
	try {
		let now = 1000;
		const controller = new CharacterController(builtinCharacter("kidori"), () => now);
		let renders = 0;
		const request = () => renders++;
		controller.typed();
		for (let i = 0; i < 50; i++) {
			now += 1;
			controller.poseFor(request);
		}
		assert.equal(sets, 1, "50 renders of one pose share one timer");
		now += 300;
		controller.poseFor(request);
		assert.equal(sets, 2, "the next frame needs its own timer");
		controller.hidden();
		controller.poseFor(request);
		assert.equal(sets, 3, "after hidden() the timer is set again");
		controller.stop();
		assert.equal(renders, 0);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		for (const t of timers) clearTimeout(t);
	}
});
