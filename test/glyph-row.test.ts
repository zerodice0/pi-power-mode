import assert from "node:assert/strict";
import test from "node:test";
import { GlyphRows } from "../glyph-row.ts";
import type { Particle } from "../particles.ts";

const marker = "\x1b_pi:c\x07";
const cursorOutside = { row: -1, col: -1, width: 1 };
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function* split(line: string) {
	for (const { segment: text } of segmenter.segment(line)) yield { text, width: /[가-힣]/.test(text) ? 2 : 1 };
}

function dot(x: number, glyph = "*", y = 0): Particle {
	return { x, y, glyph, vx: 0, vy: 0, rgb: [10, 20, 30], life: 5, maxLife: 5, size: 3 };
}

const star = "\x1b[38;2;10;20;30m*\x1b[39m";

test("particle isolates its style and restores blue, background and dim on the rest of the row", () => {
	const compositor = new GlyphRows(split, "horizontal");
	const style = "\x1b[38;2;0;180;255m\x1b[48;2;0;0;1m\x1b[2m";
	const rows = [`${style}── ghost\x1b[0m`];
	compositor.draw(rows, 8, 0, cursorOutside, [dot(1)]);
	assert.equal(rows[0], `${style}─\x1b[0m${star}${style} ghost\x1b[0m`);
});

test("combined resets, OSC links and non-SGR CSI do not leak style or take up columns", () => {
	const compositor = new GlyphRows(split, "all");
	const link = "\x1b]8;id=border;https://example.com\x1b\\", unlink = "\x1b]8;;\x07";
	const rows = [`\x1b[31m\x1b[0;2m${link}─\x1b[?25l─${unlink}\x1b[0m`];
	compositor.draw(rows, 2, 0, cursorOutside, [dot(1)]);
	assert.equal(rows[0], `\x1b[31m\x1b[0;2m${link}─\x1b[?25l\x1b[0m${unlink}${star}\x1b[2m${link}${unlink}\x1b[0m`);
});

test("both halves of Hangul and the marked cursor cell survive a particle frame", () => {
	const compositor = new GlyphRows(split, "all");
	const rows = [`한 ${marker} ─`];
	compositor.draw(rows, 5, 0, { row: 0, col: 3, width: 1 }, [dot(0), dot(1), dot(2), dot(3), dot(4)]);
	assert.equal(rows[0], `한${star}${marker} ${star}`);
});

test("particles beyond the source row pad to the screen edge and the latest particle wins", () => {
	const compositor = new GlyphRows(split, "all");
	const rows = ["x", "covered"];
	compositor.draw(rows, 8, 0, cursorOutside, [dot(5), dot(5, "+"), dot(8), dot(1, "*", 1)]);
	assert.deepEqual(rows, [`x    ${star.replace("*", "+")}  `, "covered"]);
});

test("clipping a wide cell preserves the cursor marker and trailing resets", () => {
	const compositor = new GlyphRows(split, "all");
	const rows = [` 한${marker}x\x1b[0m`];
	compositor.draw(rows, 2, 0, cursorOutside, [dot(0)]);
	assert.equal(rows[0], `${star} ${marker}\x1b[0m`);
});

test("OSC 66 rows stay byte-for-byte unchanged and the hosts keep their own border rules", () => {
	const size = "\x1b]66;w=2;어\x07";
	const rows = [` ${size} ─`, "┌─┐"];
	const particles = [dot(0), dot(2), dot(0, "*", 1), dot(1, "*", 1), dot(2, "*", 1)];
	new GlyphRows(split, "horizontal").draw(rows, 3, 1, cursorOutside, particles);
	assert.deepEqual(rows, [` ${size} ─`, `┌${star}┐`]);
	rows[1] = "┌─┐";
	new GlyphRows(split, "all").draw(rows, 3, 1, cursorOutside, particles);
	assert.equal(rows[1], star.repeat(3));
});
