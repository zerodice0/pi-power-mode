import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** Maximum input size for a single Power Mode file (config or character image). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** One read call asks for at most this much, so an abort does not wait for a whole 20 MiB read. */
const READ_CHUNK_BYTES = 1024 * 1024;

export class BoundedFileError extends Error {}

/** The part of a `FileHandle` that `readBounded` uses, so a test can stand in for it. */
export type ReadableHandle = {
	stat(): Promise<{ isFile(): boolean; size: number }>;
	read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
};

/**
 * Reads a regular file through one handle: the size check and the read see the same file. The buffer is sized from
 * the handle's size (never from the limit), and reading stops one byte past it, so a file that grows after the check
 * is refused instead of read in full.
 */
export async function readBounded(handle: ReadableHandle, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const info = await handle.stat();
	signal?.throwIfAborted();
	if (!info.isFile()) throw new BoundedFileError("not a file");
	if (info.size > maxBytes) throw new BoundedFileError(`file is too large (${info.size} bytes, at most ${maxBytes})`);
	// One spare byte shows whether the file holds more than it claimed.
	const buf = Buffer.alloc(info.size + 1);
	let filled = 0;
	while (filled < buf.length) {
		// Reads are chunked so an abort is noticed between chunks, not only after the whole file.
		const { bytesRead } = await handle.read(buf, filled, Math.min(buf.length - filled, READ_CHUNK_BYTES), filled);
		signal?.throwIfAborted();
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	if (filled > info.size) throw new BoundedFileError("the file changed while it was being read");
	return buf.subarray(0, filled);
}

/**
 * Opens `path` without blocking (a FIFO would otherwise hang the open), reads it with `readBounded`, then closes it.
 * An abort rejects with the signal's reason (not a `BoundedFileError`) and still closes the handle.
 */
export async function readBoundedFile(path: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	let handle;
	try {
		handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		throw new BoundedFileError(`cannot read the file: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		return await readBounded(handle, maxBytes, signal);
	} catch (error) {
		if (error instanceof BoundedFileError || signal?.aborted) throw error;
		throw new BoundedFileError(`cannot read the file: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		await handle.close().catch(() => {});
	}
}
