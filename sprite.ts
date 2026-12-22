/** Straight-alpha RGBA pixels. Pure data, so everything here runs without pi. */
export type Sprite = { width: number; height: number; rgba: Uint8Array };

/** Repeat every pixel `factor` times in both directions (keeps dot art crisp). */
export function scaleNearest(src: Sprite, factor: number): Sprite {
	if (factor === 1) return src;
	const width = src.width * factor;
	const height = src.height * factor;
	const rgba = new Uint8Array(width * height * 4);
	const stride = width * 4;
	const source = new DataView(src.rgba.buffer, src.rgba.byteOffset, src.rgba.byteLength);
	const pixels = new DataView(rgba.buffer);
	for (let y = 0; y < src.height; y++) {
		const start = y * factor * stride;
		let out = start;
		for (let x = 0; x < src.width; x++) {
			const pixel = source.getUint32((y * src.width + x) * 4);
			for (let i = 0; i < factor; i++, out += 4) pixels.setUint32(out, pixel);
		}
		for (let i = 1; i < factor; i++) rgba.copyWithin(start + i * stride, start, start + stride);
	}
	return { width, height, rgba };
}

// In units of 1/target of a source pixel, every overlap is an integer. Each span stores the first pixel, the
// exclusive end and the two edge weights. All pixels strictly between the edges have full weight.
function boxSpans(source: number, target: number): Uint32Array {
	const spans = new Uint32Array(target * 4);
	for (let i = 0; i < target; i++) {
		const start = i * source;
		const end = start + source;
		const first = Math.floor(start / target);
		const last = Math.ceil(end / target) - 1;
		const o = i * 4;
		spans[o] = first;
		spans[o + 1] = last + 1;
		spans[o + 2] = Math.min(end, (first + 1) * target) - start;
		spans[o + 3] = end - last * target;
	}
	return spans;
}

/** Area-average resize with premultiplied alpha, so transparent edges do not bleed dark fringes. */
export function boxResize(src: Sprite, targetW: number, targetH: number): Sprite {
	const tw = Math.max(1, Math.round(targetW));
	const th = Math.max(1, Math.round(targetH));
	const { width: sw, height: sh, rgba: s } = src;
	const out = new Uint8Array(tw * th * 4);
	const xs = boxSpans(sw, tw);
	const ys = boxSpans(sh, th);
	const stride = tw * 4;
	// Each output footprint has this same total weight in the two axes' integer units.
	const area = sw * sh;
	const row = new Float64Array(stride);
	const total = new Float64Array(stride);
	let cachedY = -1;
	// Filter one row at a time. Adjacent output rows can share the horizontal result at their common edge.
	for (let ty = 0; ty < ys.length; ty += 4) {
		const first = ys[ty]!;
		const end = ys[ty + 1]!;
		total.fill(0);
		for (let y = first; y < end; y++) {
			if (cachedY !== y) {
				cachedY = y;
				const start = y * sw * 4;
				for (let tx = 0; tx < stride; tx += 4) {
					const left = xs[tx]!;
					const right = xs[tx + 1]!;
					let r = 0;
					let g = 0;
					let b = 0;
					let a = 0;
					for (let x = left, p = start + left * 4; x < right; x++, p += 4) {
						const alpha = s[p + 3]!;
						if (alpha === 0) continue;
						const wa = alpha * (x === left ? xs[tx + 2]! : x === right - 1 ? xs[tx + 3]! : tw);
						r += s[p]! * wa;
						g += s[p + 1]! * wa;
						b += s[p + 2]! * wa;
						a += wa;
					}
					row[tx] = r;
					row[tx + 1] = g;
					row[tx + 2] = b;
					row[tx + 3] = a;
				}
			}
			const weight = y === first ? ys[ty + 2]! : y === end - 1 ? ys[ty + 3]! : th;
			for (let i = 0; i < stride; i++) total[i] = total[i]! + row[i]! * weight;
		}
		for (let x = 0, o = (ty / 4) * stride; x < stride; x += 4, o += 4) {
			const a = total[x + 3]!;
			if (a === 0) continue;
			out[o] = Math.round(total[x]! / a);
			out[o + 1] = Math.round(total[x + 1]! / a);
			out[o + 2] = Math.round(total[x + 2]! / a);
			out[o + 3] = Math.round(a / area);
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
	const sx = Math.max(0, -x);
	const sy = Math.max(0, -y);
	const rowBytes = (Math.min(sprite.width, width - x) - sx) * 4;
	const bottom = Math.min(sprite.height, height - y);
	if (rowBytes <= 0) return out;
	for (let row = sy; row < bottom; row++) {
		const so = (row * sprite.width + sx) * 4;
		out.set(sprite.rgba.subarray(so, so + rowBytes), ((y + row) * width + x + sx) * 4);
	}
	return out;
}
