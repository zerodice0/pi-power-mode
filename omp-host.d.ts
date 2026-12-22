// Subset provided by the omp binary (19.6.1). Do not install a second painter registry.
declare module "@oh-my-pi/pi-coding-agent" {
	export function getAgentDir(): string;
	export interface ExtensionContext {
		cwd: string;
		mode: "tui" | "rpc" | "print" | "json";
		ui: {
			notify(message: string, type: "info" | "warning"): void;
			composer?: {
				setShape(id: string | undefined, paddingX?: number): void;
				addDecorator(decorator: (text: string) => never[]): () => void;
			};
		};
	}
	type Message = { role: string; stopReason?: string };
	type Events = {
		session_start: unknown; session_shutdown: unknown; session_switch: unknown; agent_start: unknown;
		turn_end: { message: Message };
		agent_end: { messages: readonly Message[]; willContinue?: boolean; awaitingAsyncWork?: boolean };
	};
	export interface ExtensionAPI {
		on<K extends keyof Events>(event: K, handler: (event: Events[K], ctx: ExtensionContext) => void): void;
		registerCommand(name: string, command: {
			description: string;
			getArgumentCompletions(prefix: string): { value: string; label: string }[] | null;
			handler(args: string, ctx: ExtensionContext): Promise<void>;
		}): void;
	}
}

declare module "@oh-my-pi/pi-tui" {
	export function signal(value: number): { (): number; update(fn: (n: number) => number): void };
}

declare module "@oh-my-pi/pi-tui/term/paint" {
	export type Node = {
		kind: string; key(): string | undefined; children(): readonly Node[];
		props(): { role?: string; term?: { shape?: string }; text?: string };
	};
	export type Block = {
		rows: readonly string[]; cursor?: { row: number; col: number }; covering?: number;
	};
	export type PaintContext = {
		width: number; reduceMotion: boolean;
		images?: { cell(): { w: number; h: number } };
	};
	export type Painter = (node: Node, cx: PaintContext) => Block;
	export function painterFor(node: Pick<Node, "kind" | "props">): Painter | undefined;
	export function defineRolePainter(kind: string, role: string, painter: Painter, options?: { prefix: boolean }): void;
}

declare module "@oh-my-pi/pi-tui/text/width" {
	export function pieces(text: string): { text: string; width: number; escape: boolean }[];
	export function sliceCells(text: string, start: number, length: number): { width: number; text: string };
}

declare module "@oh-my-pi/pi-tui/driver/session" {
	export interface TerminalDriver {
		readonly columns: number;
		readonly rows: number;
		readonly images?: {
			takeSequences(screen: "main" | "alternate", rows: readonly string[]): { uploads: string; commands: string };
		};
		writeRaw(text: string): void;
		deferOutput(callback: () => void): boolean;
		onReplay(callback: () => void): () => void;
		onResize(callback: (cols: number, rows: number) => void): () => void;
		onCapabilities(callback: () => void): () => void;
	}
	export function activeTerminalDriver(): TerminalDriver | undefined;
}

declare module "@oh-my-pi/pi-tui/driver/caps/detect" {
	export function detectTerminal(env: NodeJS.ProcessEnv, options: { platform: NodeJS.Platform }): { capabilities: { images: string | null } };
}
