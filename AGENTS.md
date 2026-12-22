# pi-power-mode maintenance notes

Power Mode for pi and omp. pi uses `PowerEditor`; omp keeps its own composer. Both spawn particles at the cursor while the text changes and, on the kitty path, show a dancing dot-art character above the box.

## Layout

- `power-mode.ts`: shared `/powermode` commands, configuration and cancellable character loading. `particles.ts`: shared burst, motion and glyph colors.
- `index.ts`: pi installs `PowerEditor` through `ctx.ui.setEditorComponent` on `session_start` and on `/powermode on|off`; stops running animations on reload and shutdown; feeds `agent_start`, `turn_end` (`outcome: "error"`) and `agent_settled` (`aborted`) into the character.
- `omp.ts`: omp terminal entry point, separate `OMP_POWERMODE_CONFIG` and `OMP_POWERMODE_RENDER`. `omp-render.ts` decorates the host painter's block, not raw input. Preserve its cursor and completion rows, and restore only our painter registrations. `omp-run.ts` waits for a final `agent_end` without continuation or pending work. `omp-host.d.ts` declares the host subset; never install a separate pi-tui registry.
- `editor.ts`: `PowerEditor extends CustomEditor`. `handleInput` bursts when the text changes; `render` prepends the blank sky rows (one by default, or more if the character layout needs them) and finds the cursor from `CURSOR_MARKER`. The glyph path draws particles into the frame through `GlyphRows`. On the kitty path only the character PNG (`drawCharacter`) goes into frame line 0; `drawDirectDots` writes the particle PNG (`drawDots`) directly to the terminal. `useKitty()` picks the path (`PI_POWERMODE_RENDER`, `TMUX`, `getCapabilities().images`).
- `character-controller.ts`: shared state between the event handlers and the editor: the current character, the `CharacterMachine`, and one timer that requests a render only when the pose changes (nothing runs while the character is hidden).
- `character.ts`: loads the dot maps (`characters/*.ts`) and builds custom characters; `motion.ts`: states, frame delays, the `CharacterMachine` (collapse > jump > dance > idle); `layout.ts`: blank-line count from the cell height and the sprite position; `sprite.ts`: nearest/box resize, squash, paste; `custom-image.ts`: GIF/APNG/WebP decoding with the limits; `vendor-types.d.ts`: minimal types for the three decoders.
- `characters/`: generated dot-map modules and the hand-drawn `sources/kidori.txt` for Kidori's 24 px frames (see Dot maps below).
- `glyph-row.ts`: `GlyphRows`, used by both hosts, parses a rendered row into cells once (cached by the row string) and writes all of a frame's glyphs in one pass. It restores the row's own style after every glyph and never covers text or half a wide character.
- `character-image.ts`: encoded character PNGs, cached without the terminal column, so moving the cursor does not encode again.
- `dots.ts` and `sparse-png.ts`: the particle image. `drawDotImage` lists the painted runs and `sparse-png.ts` writes them straight as a deflate stream with constant Huffman codes; there is no raster and no zlib search. The returned `png` is a view of a shared buffer, valid until the next call. After changing the code lengths, `test/render-bounds.test.ts` must still inflate every image.
- `kitty.ts`: PNG encoder for full rasters (the character) and the kitty "transmit and display" sequence (`z=-1`, one stable image id re-sent every frame).
- `shake.ts`: pure layout of the shake: inner width, left margin, border-row offsets, the 4-frame pattern.
- `config.ts`: `power-mode.json` in pi's agent directory (`getAgentDir()`, resolved in `index.ts`; `enabled` default true, `shake` default false); `PI_POWERMODE_CONFIG` overrides the path.
- `test/`: `power-mode.test.ts` (config, shake), `omp.test.ts` (settlement, particle timing) and `character.test.ts` (dot maps, decoding and limits, motion timing, layout); `test/fixtures/` has a small GIF, APNG and WebP. Everything the tests import must stay free of host packages so `node --test` runs without pi or omp. Check the host adapters with `npm run check` and PTY trial runs.

## Rules

- Load `custom-image.ts` only through the dynamic import in `power-mode.ts`: it pulls in the three decoders, which sessions with a built-in character do not need.
- Never add `@earendil-works/*` to `dependencies` or install it into `node_modules`; pi supplies them. They are optional peers. The only runtime dependencies are the three image decoders (omggif, upng-js, node-webpmux); none is a native module (node-webpmux runs libwebp as WebAssembly). They are CommonJS, so import their default export. node-webpmux reports WebP frame offsets halved: the real pixel offset is twice the value.
- Validate with `npm run check` (temporarily links pi's packages for `tsc`) and `npm test`.
- Shake must keep text rows still: only the top border (row 0 of the editor's rows) and the bottom border (`1 + renderedVisibleLineCount`, with a scan for a `─` row as fallback) get the offset. Particle and dot positions are computed from the cursor in the finished frame, so every layout change has to happen before that scan in `render`.
- With shake off the editor must get the full `width` and no margin.
- Particles tick every 33 ms, or 50 ms inside herdr (`TERM_PROGRAM=herdr`), where each particle frame reaches herdr's remote clients as an uncompressed RGBA surface update. Particle motion and life are scaled by the step, so particles follow the same arc and live as long. Shake (4 frames) and the wait for a render after a keystroke (`MAX_FRAMES_WITHOUT_RENDER`) are counted in frames and last longer in herdr.
- Kitty dots go under the text (`z=-1`). Pi's fullscreen renderer (the default `tuiMode`) rewrites every row and re-sends every image whenever an image line changes. To avoid doing that on particle ticks, write dots outside pi's frame: save the hardware cursor, move back to the first sky row, place the dots, and restore the cursor. Particle ticks do not request pi renders on this path unless the shake offset changes. The dots' separate image ID is deleted before replacing its placement, when particles end, or when the editor is no longer a safe target.
- Pi positions the hardware cursor at the marker even when it is hidden. Its render and terminal write run synchronously, so `process.nextTick` can restore the dots after a frame that may have deleted all placements. Draw only if the focused editor still owns the cursor and the sky anchor is visible; fullscreen's dock can crop the sky rows, and either viewport can move after the editor renders.
- The character is still tracked by pi in line 0; its `r` (sky rows + 1) decides the reserved lines in regular mode. Its idle pose is one fixed frame in fullscreen (`CharacterController.peek(stillIdle)`); dance, jump and collapse still repaint.
- The character PNG covers the sky rows plus the editor's top border row; the sprite's feet reach half a cell into the border row so it stands on the line. Pixel sizes: grid 24 px, scale `max(1, round(cellHeight / 18))`. The character uses one sky row on 9x18 and 18x36 px cells.
- Events: `agent_settled` (not `turn_end`) ends a run; `turn_end` fires for every tool-calling turn. A run with an error ends in collapse, not in a jump.
- Character trial runs need a model for the agent events. Drive them with a local fake OpenAI-compatible server (a 400 answer gives `turn_end` error) registered as a provider from a throw-away extension in a temporary directory, plus a logging extension that records `agent_start`, `turn_end` and `agent_settled`; read the image timeline from the raw PTY bytes (`a=T` sequences per image id).
- Trial runs: `PI_POWERMODE_CONFIG=<temporary file> pi --no-session -ne -e <checkout>` in tmux (`send-keys`, `capture-pane`; `pipe-pane` records the raw kitty sequences). tmux always takes the character path unless `PI_POWERMODE_RENDER=kitty` forces the kitty path, whose pictures a tmux pane cannot show.
- Bump `version` in `package.json` and add a `CHANGELOG.md` entry for each release, then tag `vX.Y.Z` and create a GitHub release.
- Deploy: once published, other devices install `git:github.com/zerodice0/pi-power-mode` like the other pi-* packages and update with `pi update --extensions`. Do not copy the file into `~/.pi/agent/extensions/`, which would load a second `/powermode`.

## Dot maps

`characters/scripts/build_characters.py` reads Kidori's hand-drawn 24 px frames from `characters/sources/kidori.txt`. It still draws Kidori's 16 px maps and all maps for the other characters with `dotlib.py`. Edit the text source or generator as appropriate, not the generated `characters/*.ts`, then run `sh characters/scripts/rebuild.sh` from the repository root. It regenerates the maps, runs `check_dotmaps.py` and `validate.mjs`, and only then writes previews to `characters/preview/` (git-ignored, not in the npm package, including `all-characters.mp4` and `motion-check.png`). `characters/README.md` (Korean) documents the format, states and checks. The extension reads only the 24 px `states`; the `small` 16 px maps are unused.

Tools needed for the full rebuild: `python3`, Pillow (`pip install Pillow`, in a venv if you do not want to touch the system Python), Node 22 or newer, and `ffmpeg` for the MP4 and the motion-check strip. Generating and checking the maps needs only `python3` and Node.

## Dot-map to-do

- bun: refine the collapse silhouette.
- jelly: refine the expression and the silhouette.
- The 16 px (`small`) versions are unused and rough (`check_dotmaps.py` warns about them); either improve them for a smaller layout or drop them from the generator.

## Known gaps

- The kitty path in fullscreen (alt-screen) pi has been checked by emitted sequences in a headless terminal, not on screen. Particle ticks no longer repaint the character, but the dots can vanish for a frame when pi repaints images. The fallback is `PI_POWERMODE_RENDER=char`.
- Custom images are decoded on pi's main thread when the command runs or the session starts, with a yield to the event loop between frames. The decode time of the largest allowed file was not measured; the 16M-pixel total limit is a guess at keeping it to about a second.
- Typing with shake on is not verified when the terminal is resized mid-animation.
- The pi entry replaces the editor, so it cannot coexist with another extension that does. The omp entry depends on the 19.6.1 terminal painter API and does not decorate native Tern surfaces.
- The kitty path is verified only by its emitted sequences, not by pixels, outside a kitty-capable terminal.
