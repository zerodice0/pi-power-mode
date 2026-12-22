import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readBounded, readBoundedFile } from "../bounded-file.ts";
import { decodeImage, loadImageFile } from "../custom-image.ts";
import { powerMode } from "../power-mode.ts";
import { Latest } from "../safe-text.ts";

const root = mkdtempSync(join(tmpdir(), "pm-cancel-"));
after(() => rmSync(root, { recursive: true, force: true }));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const isAbort = (error: unknown) => error instanceof Error && error.name === "AbortError";

test("Latest aborts the signal of a ticket as soon as a newer ticket or an invalidation makes it stale", () => {
	const latest = new Latest();
	const first = latest.next();
	assert.ok(!first.aborted);
	const second = latest.next();
	assert.ok(first.aborted && !second.aborted);
	latest.invalidate();
	assert.ok(second.aborted);
	assert.ok(!latest.next().aborted);
});

test("readBounded stops reading once its signal is aborted and never fills the rest of the buffer", async () => {
	const controller = new AbortController();
	let reads = 0;
	const size = 5 * 1024 * 1024;
	const handle = {
		stat: async () => ({ isFile: () => true, size }),
		read: async (buffer: Uint8Array, offset: number, length: number) => {
			reads++;
			const bytesRead = Math.min(length, size - offset);
			buffer.fill(1, offset, offset + bytesRead);
			// The image choice changes while the first chunk is being read.
			controller.abort();
			return { bytesRead };
		},
	};
	await assert.rejects(readBounded(handle, size, controller.signal), isAbort);
	assert.equal(reads, 1);
	// An unaborted signal reads the whole file in several chunks.
	reads = 0;
	const whole = await readBounded(handle, size, new AbortController().signal);
	assert.equal(whole.length, size);
	assert.ok(reads > 1);
});

test("readBoundedFile does not open the file when the signal is already aborted, and reads it when it is not", async () => {
	const path = join(root, "file.bin");
	writeFileSync(path, "hello");
	await assert.rejects(readBoundedFile(path, 100, AbortSignal.abort()), isAbort);
	// A missing file would give a different error if open ran first.
	await assert.rejects(readBoundedFile(join(root, "missing"), 100, AbortSignal.abort()), isAbort);
	assert.equal((await readBoundedFile(path, 100, new AbortController().signal)).toString(), "hello");
});

test("an abort during the read of a real file rejects with the abort, never with an unreadable-file error", async () => {
	const path = join(root, "big.bin");
	writeFileSync(path, Buffer.alloc(8 * 1024 * 1024, 1));
	const controller = new AbortController();
	const pending = readBoundedFile(path, 20 * 1024 * 1024, controller.signal);
	setImmediate(() => controller.abort());
	// Either the abort lands before the read ends (AbortError) or the read already finished; it never fails otherwise.
	await pending.then(
		(buf) => assert.equal(buf.length, 8 * 1024 * 1024),
		(error) => assert.ok(isAbort(error), String(error)),
	);
});

test("a new character choice or shutdown supersedes a pending custom image import", async () => {
	const notices: string[] = [];
	const context = { cwd: root, ui: { notify: (message: string) => notices.push(message) } };
	const mode = powerMode(join(root, "load-config.json"), () => {});
	const pending = mode.command.handler(`character ${fixture("anim.gif")}`, context);
	await mode.command.handler("character bun", context);
	await pending;
	assert.equal(mode.controller.character?.name, "bun");
	assert.equal(notices.length, 1);

	const stopping = mode.command.handler(`character ${fixture("anim.gif")}`, context);
	mode.stop();
	await stopping;
	assert.equal(mode.controller.character?.name, "bun");
	assert.equal(notices.length, 1);
});

for (const name of ["anim.gif", "anim.apng", "anim.webp"]) {
	test(`decoding ${name} stops when the signal is aborted right after it starts, with the same result when it is not`, async () => {
		const buf = readFileSync(fixture(name));
		const controller = new AbortController();
		const pending = decodeImage(buf, controller.signal);
		controller.abort();
		await assert.rejects(pending, isAbort);
		await assert.rejects(decodeImage(buf, AbortSignal.abort()), isAbort);
		await assert.rejects(loadImageFile(fixture(name), AbortSignal.abort()), isAbort);
		const plain = await decodeImage(buf);
		const withSignal = await decodeImage(buf, new AbortController().signal);
		assert.deepEqual(withSignal, plain);
	});
}
