# pi-power-mode maintenance notes

pi extension that replaces pi's input editor with `PowerEditor`, which spawns particles at the cursor while the text changes and, on the kitty path, shows a dancing dot-art character above the box.

## Layout

- `index.ts`: `/powermode on|off|status|shake on|off|character <name|file|default|off>`, config state, installs `PowerEditor` through `ctx.ui.setEditorComponent` on `session_start` and on `/powermode on|off`; stops running animations on reload and shutdown; feeds `agent_start`, `turn_end` (`outcome: "error"`) and `agent_settled` (`aborted`) into the character.
- `editor.ts`: `PowerEditor extends CustomEditor`. `handleInput` bursts when the text changes; `render` prepends the blank sky rows (one, or the character's height), finds the cursor from `CURSOR_MARKER`, and draws either characters (`drawGlyphs`) or one transparent PNG of dots (`drawDots`, kitty path) plus the character PNG (`drawCharacter`) into the frame. `placeImages` writes both images into line 0. `useKitty()` picks the path (`PI_POWERMODE_RENDER`, `TMUX`, `getCapabilities().images`).
- `character-controller.ts`: shared state between the event handlers and the editor: the current character, the `CharacterMachine`, and one timer that requests a render only when the pose changes (nothing runs while the character is hidden).
- `character.ts`: loads the dot maps (`characters/*.ts`) and builds custom characters; `motion.ts`: states, frame delays, the `CharacterMachine` (collapse > jump > dance > idle); `layout.ts`: blank-line count from the cell height and the sprite position; `sprite.ts`: nearest/box resize, squash, paste; `custom-image.ts`: GIF/APNG/WebP decoding with the limits; `vendor-types.d.ts`: minimal types for the three decoders.
- `characters/`: dot-map sources (see Dot maps below).
- `kitty.ts`: PNG encoder and the kitty "transmit and display" sequence (`z=-1`, one stable image id re-sent every frame).
- `shake.ts`: pure layout of the shake: inner width, left margin, border-row offsets, the 4-frame pattern.
- `config.ts`: `power-mode.json` in pi's agent directory (`getAgentDir()`, resolved in `index.ts`; `enabled` default true, `shake` default false); `PI_POWERMODE_CONFIG` overrides the path.
- `test/`: `power-mode.test.ts` (config, shake) and `character.test.ts` (dot maps, decoding and limits, motion timing, layout); `test/fixtures/` has a small GIF, APNG and WebP. Everything the tests import must stay free of pi packages so `node --test` runs without pi; `editor.ts` and `index.ts` are the only files that import pi and are checked by `npm run check` and by trial runs.

## Rules

- Never add `@earendil-works/*` to `dependencies` or install it into `node_modules`; pi supplies them. They are optional peers. The only runtime dependencies are the three image decoders (omggif, upng-js, node-webpmux); none is a native module (node-webpmux runs libwebp as WebAssembly). They are CommonJS, so import their default export. node-webpmux reports WebP frame offsets halved: the real pixel offset is twice the value.
- Validate with `npm run check` (temporarily links pi's packages for `tsc`) and `npm test`.
- Shake must keep text rows still: only the top border (row 0 of the editor's rows) and the bottom border (`1 + renderedVisibleLineCount`, with a scan for a `─` row as fallback) get the offset. Particle and dot positions are computed from the cursor in the finished frame, so every layout change has to happen before that scan in `render`.
- With shake off the editor must get the full `width` and no margin.
- Kitty dots go under the text (`z=-1`); the particle image must not span blank rows below the sky rows because pi's regular renderer treats them as reserved image rows.
- Images share line 0, character first: pi's regular renderer reads only the first image of a line (id and `r=` rows), so the character's `r` (sky rows + 1) decides the reserved lines, and the particle image sends its own delete before each re-send. Its delete is also appended when the particles vanish. Fullscreen (alt-screen, pi's default `tuiMode`; `tui.mode === "fullscreen"`) deletes all placements and re-emits image lines whenever an image row changes, so the idle pose is one fixed frame there (`CharacterController.peek(stillIdle)`); dance, jump and collapse still repaint.
- The character PNG covers the sky rows plus the editor's top border row; the sprite's feet reach half a cell into the border row so it stands on the line. Pixel sizes: grid 24 px, scale `2 * max(1, round(cellHeight / 18))`.
- Events: `agent_settled` (not `turn_end`) ends a run; `turn_end` fires for every tool-calling turn. A run with an error ends in collapse, not in a jump.
- Character trial runs need a model for the agent events. Drive them with a local fake OpenAI-compatible server (a 400 answer gives `turn_end` error) registered as a provider from a throw-away extension in a temporary directory, plus a logging extension that records `agent_start`, `turn_end` and `agent_settled`; read the image timeline from the raw PTY bytes (`a=T` sequences per image id).
- Trial runs: `PI_POWERMODE_CONFIG=<temporary file> pi --no-session -ne -e <checkout>` in tmux (`send-keys`, `capture-pane`; `pipe-pane` records the raw kitty sequences). tmux always takes the character path unless `PI_POWERMODE_RENDER=kitty` forces the kitty path, whose pictures a tmux pane cannot show.
- Bump `version` in `package.json` and add a `CHANGELOG.md` entry for each release, then tag `vX.Y.Z` and create a GitHub release.
- Deploy: once published, other devices install `git:github.com/zerodice0/pi-power-mode` like the other pi-* packages and update with `pi update --extensions`. Do not copy the file into `~/.pi/agent/extensions/`, which would load a second `/powermode`.

## Dot maps

`characters/*.ts` are generated from `characters/scripts/build_characters.py` (and `dotlib.py`); edit the generator, then run `sh characters/scripts/rebuild.sh` from the repository root. It regenerates the maps, runs `check_dotmaps.py` and `validate.mjs`, and only then writes previews to `characters/preview/` (git-ignored, not in the npm package, including `all-characters.mp4` and `motion-check.png`). `characters/README.md` (Korean) documents the format, states and checks. The extension reads only the 24 px `states`; the `small` 16 px maps are unused.

Tools needed for the full rebuild: `python3`, Pillow (`pip install Pillow`, in a venv if you do not want to touch the system Python), Node 22 or newer, and `ffmpeg` for the MP4 and the motion-check strip. Generating and checking the maps needs only `python3` and Node.

## Dot-map to-do

- bun: refine the collapse silhouette.
- jelly: refine the expression and the silhouette.
- The 16 px (`small`) versions are unused and rough (`check_dotmaps.py` warns about them); either improve them for a smaller layout or drop them from the generator.

## Known gaps

- Fullscreen (alt-screen) pi, pi's default mode, with the kitty path is verified only by its emitted sequences in a headless terminal: the renderer there deletes all placements and re-emits every image line whenever an image row changes, so the 30 fps particle animation (which also re-sends the character) may flicker or be slow. Check it on a screen before relying on it; the fallback is `PI_POWERMODE_RENDER=char`.
- Custom images are decoded on pi's main thread when the command runs or the session starts, with a yield to the event loop between frames. The decode time of the largest allowed file was not measured; the 16M-pixel total limit is a guess at keeping it to about a second.
- Typing with shake on is not verified when the terminal is resized mid-animation.
- It replaces the editor, so it cannot coexist with another extension that does.
- The kitty path is verified only by its emitted sequences, not by pixels, outside a kitty-capable terminal.
