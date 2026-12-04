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
		toRGBA8(img: Decoded): ArrayBuffer[];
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
		frames: { x: number; y: number; width: number; height: number; delay: number; blend: boolean; dispose: boolean }[];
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
