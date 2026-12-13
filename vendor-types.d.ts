// The three image decoders ship no type declarations; only the parts used here are declared.
declare module "omggif" {
	class GifReader {
		constructor(buf: Uint8Array);
		width: number;
		height: number;
		numFrames(): number;
		frameInfo(index: number): { x: number; y: number; width: number; height: number; delay: number; disposal: number };
		decodeAndBlitFrameRGBA(index: number, pixels: Uint8Array): void;
	}
	const omggif: { GifReader: typeof GifReader };
	export default omggif;
}

declare module "upng-js" {
	type Decoded = { width: number; height: number; frames: { delay: number }[] };
	const UPNG: {
		decode(buf: ArrayBuffer): Decoded;
		toRGBA8: {
			(img: Decoded): ArrayBuffer[];
			/** Converts the rows of one frame, in the image's color type and depth, to RGBA. */
			decodeImage(data: Uint8Array, width: number, height: number, image: unknown): Uint8Array;
		};
	};
	export default UPNG;
}

declare module "node-webpmux" {
	class Image {
		static initLib(): Promise<void>;
		load(source: string | Buffer): Promise<void>;
		width: number;
		height: number;
		hasAnim: boolean;
		/**
		 * `x` and `y` are the raw ANMF values, which the WebP format stores halved: the frame's real pixel offset is
		 * `2 * x` and `2 * y`. `width` and `height` are real pixels.
		 */
		frames: {
			x: number;
			y: number;
			width: number;
			height: number;
			delay: number;
			blend: boolean;
			dispose: boolean;
			/** Size read from the compressed data itself, which may differ from `width` and `height`. */
			vp8?: { width: number; height: number };
			vp8l?: { width: number; height: number };
		}[];
		/** Parsed chunks. `extended` is the VP8X size; `vp8` and `vp8l` the size stored in the compressed data. */
		data: {
			extended?: { width: number; height: number };
			vp8?: { width: number; height: number };
			vp8l?: { width: number; height: number };
		};
		getImageData(): Promise<Buffer>;
		getFrameData(index: number): Promise<Buffer>;
		setImageData(rgba: Buffer, options?: { width?: number; height?: number; lossless?: number; exact?: boolean }): Promise<void>;
		/** Writes the file, or returns it as a Buffer when `path` is null. */
		save(path: string | null, options?: { width?: number; height?: number; frames?: unknown[] }): Promise<Buffer>;
		static getEmptyImage(animated?: boolean): Promise<Image>;
		static save(path: string | null, options: { width?: number; height?: number; frames?: unknown[] }): Promise<Buffer>;
	}
	const webpmux: { Image: typeof Image };
	export default webpmux;
}
