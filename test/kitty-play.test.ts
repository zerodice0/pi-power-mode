import assert from "node:assert/strict";
import test from "node:test";
import {
	place, placeAt, play, playbackFor, removeImage, removePlacement, storeAnimation, storeImage, type Playback,
} from "../kitty-play.ts";

function commands(sequence: string) {
	const chunks = sequence.split("\x1b\\");
	assert.equal(chunks.pop(), "");
	return chunks.map(chunk => {
		assert.ok(chunk.startsWith("\x1b_G"));
		const sep = chunk.indexOf(";");
		assert.ok(sep > 3);
		const keys = chunk.slice(3, sep);
		const fields = Object.fromEntries(keys.split(",").map(key => key.split("=")));
		assert.equal(fields.q, "2");
		return { keys, fields, data: chunk.slice(sep + 1) };
	});
}

function bytes(length: number): Buffer {
	const data = Buffer.allocUnsafe(length);
	for (let i = 0; i < length; i++) data[i] = (i * 37 + length) & 255;
	return data;
}

test("animation playback is selected by terminal and numeric release version", () => {
	const cases: [NodeJS.ProcessEnv, Playback][] = [
		[{}, "repaint"],
		[{ TERM: "xterm-kitty" }, "animate"],
		[{ TERM_PROGRAM: "kitty", KITTY_WINDOW_ID: "1" }, "animate"],
		[{ KITTY_WINDOW_ID: "1" }, "animate"],
		[{ TERM_PROGRAM: "vscode", TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ TERM_PROGRAM: "WezTerm", TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ TERM_PROGRAM: "herdr", TERM_PROGRAM_VERSION: "0.9.4", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ TERM_PROGRAM: "herdr", TERM_PROGRAM_VERSION: "0.9.5", KITTY_WINDOW_ID: "1" }, "crop"],
		[{ TERM_PROGRAM: "herdr", TERM_PROGRAM_VERSION: "0.10.0" }, "crop"],
		[{ TERM_PROGRAM: "herdr", TERM: "xterm-kitty" }, "repaint"],
		[{ HERDR_ENV: "1", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ HERDR_PANE_ID: "1", TERM_PROGRAM: "kitty", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.1", KITTY_WINDOW_ID: "1" }, "repaint"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0" }, "animate"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.10.0" }, "animate"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0-arch2.1" }, "animate"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0-rc.1" }, "repaint"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0-rc1" }, "repaint"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0-main+abc123" }, "repaint"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "v1.4.0+build.1" }, "animate"],
		[{ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0junk" }, "repaint"],
		[{ TERM_PROGRAM: "herdr", TERM_PROGRAM_VERSION: "0.10" }, "repaint"],
		[{ TERM: "xterm-kitty", TMUX: "session" }, "repaint"],
		[{ TERM_PROGRAM: "herdr", TERM_PROGRAM_VERSION: "0.9.5", TMUX: "session" }, "repaint"],
		[{ TERM: "xterm-kitty", OMP_POWERMODE_PLAYBACK: "repaint" }, "repaint"],
		[{ TMUX: "session", OMP_POWERMODE_PLAYBACK: "animate" }, "animate"],
		[{ TERM: "xterm-kitty", OMP_POWERMODE_PLAYBACK: "crop" }, "crop"],
		[{ TERM: "xterm-kitty", OMP_POWERMODE_PLAYBACK: "invalid" }, "animate"],
	];
	for (const [env, expected] of cases) assert.equal(playbackFor(env), expected, JSON.stringify(env));
});

test("stores unseen PNG data in at most 4096 base64 bytes per command", () => {
	for (const length of [1, 3072, 3073, 7000]) {
		const source = bytes(length);
		const chunks = commands(storeImage(source, 27));
		assert.equal(chunks[0]!.fields.a, "t");
		assert.equal(chunks[0]!.fields.f, "100");
		assert.equal(chunks[0]!.fields.i, "27");
		for (const [i, chunk] of chunks.entries()) {
			const final = i === chunks.length - 1;
			assert.equal(chunk.fields.m, final ? "0" : "1");
			assert.ok(final ? chunk.data.length <= 4096 : chunk.data.length === 4096);
			if (i > 0) assert.deepEqual(Object.keys(chunk.fields), ["q", "m"]);
		}
		assert.deepEqual(Buffer.from(chunks.map(c => c.data).join(""), "base64"), source);
	}
});

test("stores replacing animation frames with explicit gaps and leaves frame 1 stopped", () => {
	const pngs = [bytes(3073), bytes(7000), bytes(9), bytes(13)];
	const chunks = commands(storeAnimation(pngs, [33, 0, 45, Infinity], 27));
	const control = chunks.pop()!;
	assert.deepEqual(control.fields, { q: "2", a: "a", i: "27", r: "1", z: "33", c: "1", s: "1" });
	assert.equal(control.data, "");
	const transmitted: Buffer[] = [];
	let pending = "";
	for (const { fields, data } of chunks) {
		const root = transmitted.length === 0;
		assert.ok(data.length <= 4096);
		if (pending) {
			assert.deepEqual(Object.keys(fields), root ? ["q", "m"] : ["q", "a", "m"]);
		} else {
			assert.equal(fields.i, "27");
			assert.equal(fields.f, "100");
			if (!root) {
				assert.equal(fields.X, "1");
				assert.equal(fields.z, ["-1", "45", "2147483647"][transmitted.length - 1]);
			}
		}
		assert.equal(fields.a, root ? (pending ? undefined : "t") : "f");
		pending += data;
		if (fields.m === "0") {
			transmitted.push(Buffer.from(pending, "base64"));
			pending = "";
		} else {
			assert.equal(fields.m, "1");
		}
	}
	assert.equal(pending, "");
	assert.deepEqual(transmitted, pngs);
	assert.equal(commands(storeAnimation([pngs[0]!], [Infinity], 27)).at(-1)!.fields.z, "2147483647");
});

test("replays from frame 1 with a fresh timer and an explicit loop budget", () => {
	for (const loop of [false, true]) {
		assert.deepEqual(commands(play(27, loop)).map(c => c.fields), [
			{ q: "2", a: "a", i: "27", c: "1", s: "1" },
			{ q: "2", a: "a", i: "27", s: "3", v: loop ? "1" : "2" },
		]);
	}
});

test("places stored images below text without host id rewriting or cursor movement", () => {
	const crop = { x: 0, y: 16, w: 10, h: 21 };
	const parent = { id: 8, placement: 9 };
	const plain = { q: "2", a: "p", i: "27", p: "2", C: "1", c: "3", r: "4", z: "-1" };
	const cropped = { ...plain, x: "0", y: "16", w: "10", h: "21" };
	for (const [sequence, expected] of [
		[place(27, 2, 3, 4), plain],
		[place(27, 2, 3, 4, crop), cropped],
		[placeAt(parent, 27, 2, 3, 4, crop), { ...cropped, P: "8", Q: "9" }],
	] as const) {
		const [command] = commands(sequence);
		assert.ok(command!.keys.startsWith("q=2,a=p,i=27,p=2,"));
		assert.deepEqual(command!.fields, expected);
		assert.equal(command!.data, "");
	}
	assert.deepEqual(commands(removePlacement(27, 2))[0]!.fields, { q: "2", a: "d", d: "i", i: "27", p: "2" });
	assert.deepEqual(commands(removeImage(27))[0]!.fields, { q: "2", a: "d", d: "I", i: "27" });
});
