/** Straight-alpha RGBA pixels. Pure data, so everything here runs without pi. */
export type Sprite = { width: number; height: number; rgba: Uint8Array };

/** Repeat every pixel `factor` times in both directions (keeps dot art crisp). */
export function scaleNearest(src: Sprite, factor: number): Sprite {
	if (factor === 1) return src;
	const width = src.width * factor;
	const height = src.height * factor;
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		const sy = Math.floor(y / factor);
		for (let x = 0; x < width; x++) {
			const so = (sy * src.width + Math.floor(x / factor)) * 4;
			rgba.set(src.rgba.subarray(so, so + 4), (y * width + x) * 4);
		}
	}
	return { width, height, rgba };
}

/** Area-average resize with premultiplied alpha, so transparent edges do not bleed dark fringes. */
export function boxResize(src: Sprite, targetW: number, targetH: number): Sprite {
	const tw = Math.max(1, Math.round(targetW));
	const th = Math.max(1, Math.round(targetH));
	const { width: sw, height: sh, rgba: s } = src;
	const out = new Uint8Array(tw * th * 4);
	for (let ty = 0; ty < th; ty++) {
		const y0 = (ty * sh) / th;
		const y1 = ((ty + 1) * sh) / th;
		for (let tx = 0; tx < tw; tx++) {
			const x0 = (tx * sw) / tw;
			const x1 = ((tx + 1) * sw) / tw;
			let r = 0;
			let g = 0;
			let b = 0;
			let a = 0;
			let weights = 0;
			for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
				const wy = Math.min(y + 1, y1) - Math.max(y, y0);
				for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
					const w = wy * (Math.min(x + 1, x1) - Math.max(x, x0));
					const p = (y * sw + x) * 4;
					const pa = s[p + 3]! / 255;
					r += s[p]! * pa * w;
					g += s[p + 1]! * pa * w;
					b += s[p + 2]! * pa * w;
					a += pa * w;
					weights += w;
				}
			}
			const o = (ty * tw + tx) * 4;
			if (a > 0) {
				out[o] = Math.round(r / a);
				out[o + 1] = Math.round(g / a);
				out[o + 2] = Math.round(b / a);
				out[o + 3] = Math.round((255 * a) / weights);
			}
		}
	}
	return { width: tw, height: th, rgba: out };
}

/** Largest copy that fits `maxW` x `maxH`, keeping the aspect ratio: whole-number enlargement, area-average reduction. */
export function fitWithin(src: Sprite, maxW: number, maxH: number): Sprite {
	const scale = Math.min(maxW / src.width, maxH / src.height);
	if (scale >= 1) return scaleNearest(src, Math.floor(scale));
	return boxResize(src, src.width * scale, src.height * scale);
}

/** Only shrink: images already within `max` pixels on both sides are returned as they are. */
export function limitSize(src: Sprite, max: number): Sprite {
	if (src.width <= max && src.height <= max) return src;
	return fitWithin(src, max, max);
}

/**
 * Like `limitSize`, but the result never shares memory with `src`: a shrunk image is a new buffer anyway, so only an
 * image already within `max` is copied. Use it on a buffer that is reused afterwards (a canvas being composed).
 */
export function limitSizeCopy(src: Sprite, max: number): Sprite {
	const sprite = limitSize(src, max);
	return sprite === src ? { ...src, rgba: new Uint8Array(src.rgba) } : sprite;
}

/** Flatten vertically (the bottom edge stays where it is, the caller anchors it). */
export function squashHeight(src: Sprite, factor: number): Sprite {
	if (factor >= 1) return src;
	return boxResize(src, src.width, Math.max(1, Math.round(src.height * factor)));
}

/** Copy `sprite` into a transparent `width` x `height` canvas at (x, y); pixels outside the canvas are dropped. */
export function paste(width: number, height: number, sprite: Sprite, x: number, y: number): Uint8Array {
	const out = new Uint8Array(width * height * 4);
	for (let sy = 0; sy < sprite.height; sy++) {
		const dy = y + sy;
		if (dy < 0 || dy >= height) continue;
		for (let sx = 0; sx < sprite.width; sx++) {
			const dx = x + sx;
			if (dx < 0 || dx >= width) continue;
			const so = (sy * sprite.width + sx) * 4;
			out.set(sprite.rgba.subarray(so, so + 4), (dy * width + dx) * 4);
		}
	}
	return out;
}
