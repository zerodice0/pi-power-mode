import { DOT_MAX_PX, DOT_MIN_PX, type DotParticle } from "./dots.ts";

export const FRAME_MS = 33;
const MAX_PARTICLES = 80;
const GRAVITY = 0.09;
const GLYPHS = ["*", "+", "•", "·", "x", "o"];
export type Particle = DotParticle & { vx: number; vy: number; glyph: string };

// Herdr forwards each frame as an uncompressed RGBA surface to remote clients.
export function frameMs(): number {
	return process.env.TERM_PROGRAM === "herdr" ? 50 : FRAME_MS;
}

function color(h: number): [number, number, number] {
	const f = (n: number) => {
		const k = (n + h / 60) % 6;
		return Math.round(255 * (1 - 0.75 * Math.max(0, Math.min(k, 4 - k, 1))));
	};
	return [f(5), f(3), f(1)];
}

export function burst(particles: Particle[], x: number, y: number): void {
	const hue = Math.random() * 360;
	for (let i = 0; i < 6; i++) {
		const life = 10 + Math.floor(Math.random() * 10);
		particles.push({
			x, y, vx: (Math.random() - 0.5) * 1.6, vy: -0.35 - Math.random() * 0.6,
			life, maxLife: life,
			glyph: GLYPHS[Math.floor(Math.random() * GLYPHS.length)]!,
			size: DOT_MIN_PX + Math.floor(Math.random() * (DOT_MAX_PX - DOT_MIN_PX + 1)),
			rgb: color((hue + Math.random() * 60) % 360),
		});
	}
	if (particles.length > MAX_PARTICLES) particles.splice(0, particles.length - MAX_PARTICLES);
}

export function advance(particles: Particle[], elapsedMs: number): void {
	const step = elapsedMs / FRAME_MS;
	let kept = 0;
	for (const p of particles) {
		p.life -= step;
		if (p.life <= 0) continue;
		p.x += p.vx * step;
		// Include gravity during the skipped fraction of a 33 ms step.
		p.y += p.vy * step + (GRAVITY * step * (step - 1)) / 2;
		p.vy += GRAVITY * step;
		particles[kept++] = p;
	}
	particles.length = kept;
}

export function coloredGlyph(p: Particle): string {
	const fade = 0.35 + 0.65 * (p.life / p.maxLife);
	const rgb = p.rgb;
	return `\x1b[38;2;${Math.round(rgb[0] * fade)};${Math.round(rgb[1] * fade)};${Math.round(rgb[2] * fade)}m${p.glyph}\x1b[39m`;
}
