/**
 * Makes text from outside (file paths, error messages) safe to show in a notification. Only terminal control
 * sequences and control characters are removed: ESC sequences (OSC, CSI, DCS and the like) with their payload, other
 * C0/C1 controls, DEL, line separators and bidi overrides. Everything else, including spaces, is kept unchanged, so a
 * legitimate path is shown as it is. Free of pi packages so `node --test` can import it.
 */
export function safeText(value: unknown): string {
	const text = value instanceof Error ? value.message : String(value);
	return text
		// Whole sequences first, so their payload does not stay behind as plain text.
		.replace(/\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g, "")
		.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?/g, "")
		.replace(/\u001b[P^_X][^\u001b\u009c]*(?:\u001b\\|\u009c)?/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
}

/** The signal doubles as a ticket: a new choice or session shutdown cancels the old work and its result. */
export class Latest {
	private current?: AbortController;
	next(): AbortSignal {
		this.invalidate();
		this.current = new AbortController();
		return this.current.signal;
	}
	invalidate(): void {
		this.current?.abort();
	}
	isCurrent(signal: AbortSignal): boolean {
		return signal === this.current?.signal && !signal.aborted;
	}
}
