import { KITTY_Z, kittyPngSequence } from "./kitty.ts";

export type Playback = "animate" | "crop" | "repaint";

function versionAtLeast(version: string | undefined, major: number, minor: number, patch: number): boolean {
	const parts = version?.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+]([\da-z.+-]+))?$/i);
	if (!parts) return false;
	const order = Number(parts[1]) - major || Number(parts[2]) - minor || Number(parts[3]) - patch;
	// Distributions append their package revision (1.4.0-arch2.1). Only a development build may predate the release.
	return order > 0 || (order === 0 && !/^(?:dev|alpha|beta|rc|pre|preview|nightly|tip|main|head)(?![a-z])/i.test(parts[4] ?? ""));
}

export function playbackFor(env: NodeJS.ProcessEnv): Playback {
	const override = env.OMP_POWERMODE_PLAYBACK;
	if (override === "animate" || override === "crop" || override === "repaint") return override;
	if (env.TMUX) return "repaint";
	const program = env.TERM_PROGRAM?.toLowerCase(), version = env.TERM_PROGRAM_VERSION;
	if (program === "herdr") return versionAtLeast(version, 0, 9, 5) ? "crop" : "repaint";
	if (env.HERDR_ENV === "1" || env.HERDR_PANE_ID) return "repaint";
	if (program === "ghostty") return versionAtLeast(version, 1, 4, 0) ? "animate" : "repaint";
	if ((!program || program === "kitty") && (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty")) return "animate";
	return "repaint";
}

/** Transmit without placing the image. */
export function storeImage(png: Buffer | string, id: number): string {
	return kittyPngSequence(png, "t", `i=${id}`);
}

function frameGap(ms: number): number {
	// The wire has no infinity; the largest signed gap holds for about 25 days.
	return ms > 0 ? Math.min(0x7fffffff, Math.max(1, Math.round(ms))) : -1;
}

/** Store same-size PNG frames, leaving frame 1 selected and playback stopped. */
export function storeAnimation(pngs: readonly (Buffer | string)[], gaps: readonly number[], id: number): string {
	if (!pngs.length || gaps.length !== pngs.length) throw new RangeError("An animation needs one gap per picture");
	let out = storeImage(pngs[0]!, id);
	for (let i = 1; i < pngs.length; i++) {
		out += kittyPngSequence(pngs[i]!, "f", `i=${id},X=1,z=${frameGap(gaps[i]!)}`);
	}
	return out + `\x1b_Gq=2,a=a,i=${id},r=1,z=${frameGap(gaps[0]!)},c=1,s=1;\x1b\\`;
}

export function play(id: number, loop: boolean): string {
	// A seek alone leaves the timer unchanged if frame 1 is already showing.
	return `\x1b_Gq=2,a=a,i=${id},c=1,s=1;\x1b\\\x1b_Gq=2,a=a,i=${id},s=3,v=${loop ? 1 : 2};\x1b\\`;
}

export type Crop = { x: number; y: number; w: number; h: number };
type Parent = { id: number; placement: number; dx?: number; dy?: number };

function placementCommand(id: number, placement: number, cols: number, rows: number, crop?: Crop, parent?: Parent): string {
	// Avoid the a=p,q=2,C=1,i= prefix that omp rewrites as a host-managed image.
	return `\x1b_Gq=2,a=p,i=${id},p=${placement},C=1,c=${cols},r=${rows},z=${KITTY_Z}` +
		(crop ? `,x=${crop.x},y=${crop.y},w=${crop.w},h=${crop.h}` : "") +
		(parent ? `,P=${parent.id},Q=${parent.placement}${parent.dx ? `,H=${parent.dx}` : ""}${parent.dy ? `,V=${parent.dy}` : ""}` : "") +
		";\x1b\\";
}

export function place(id: number, placement: number, cols: number, rows: number, crop?: Crop): string {
	return placementCommand(id, placement, cols, rows, crop);
}

export function placeAt(parent: Parent, id: number, placement: number, cols: number, rows: number, crop?: Crop): string {
	return placementCommand(id, placement, cols, rows, crop, parent);
}

export function removePlacement(id: number, placement: number): string {
	return `\x1b_Gq=2,a=d,d=i,i=${id},p=${placement};\x1b\\`;
}

export function removeImage(id: number): string {
	return `\x1b_Gq=2,a=d,d=I,i=${id};\x1b\\`;
}
