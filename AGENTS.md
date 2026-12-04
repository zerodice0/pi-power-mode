# pi-power-mode maintenance notes

pi extension that replaces pi's input editor with `PowerEditor`, which spawns particles at the cursor while the text changes.

## Layout

- `index.ts`: `/powermode on|off|status|shake on|off`, config state, installs `PowerEditor` through `ctx.ui.setEditorComponent` on `session_start` and on `/powermode on|off`; stops running animations on reload and shutdown.
- `editor.ts`: `PowerEditor extends CustomEditor`. `handleInput` bursts when the text changes; `render` prepends one blank sky row, finds the cursor from `CURSOR_MARKER`, and draws either characters (`drawGlyphs`) or one transparent PNG of dots (`drawDots`, kitty path) into the frame. `useKitty()` picks the path (`PI_POWERMODE_RENDER`, `TMUX`, `getCapabilities().images`).
- `kitty.ts`: PNG encoder and the kitty "transmit and display" sequence (`z=-1`, one stable image id re-sent every frame).
- `shake.ts`: pure layout of the shake: inner width, left margin, border-row offsets, the 4-frame pattern.
- `config.ts`: `power-mode.json` in pi's agent directory (`getAgentDir()`, resolved in `index.ts`; `enabled` default true, `shake` default false); `PI_POWERMODE_CONFIG` overrides the path.
- `power-mode.test.ts`: tests for `config.ts` and `shake.ts` (these two must not import pi packages so `node --test` runs without pi).

## Rules

- Never add `@earendil-works/*` to `dependencies` or install it into `node_modules`; pi supplies them. They are optional peers.
- Validate with `npm run check` (temporarily links pi's packages for `tsc`) and `npm test`.
- Shake must keep text rows still: only the top border (row 0 of the editor's rows) and the bottom border (`1 + renderedVisibleLineCount`, with a scan for a `─` row as fallback) get the offset. Particle and dot positions are computed from the cursor in the finished frame, so every layout change has to happen before that scan in `render`.
- With shake off the editor must get the full `width` and no margin.
- Kitty dots go under the text (`z=-1`); the image must not span blank rows because pi's renderer treats them as reserved image rows.
- Trial runs: `PI_POWERMODE_CONFIG=/tmp/x.json pi --no-session -ne -e <checkout>` in tmux (`send-keys`, `capture-pane`; `pipe-pane` records the raw kitty sequences). tmux always takes the character path unless `PI_POWERMODE_RENDER=kitty` forces the kitty path, whose pictures a tmux pane cannot show.
- Bump `version` in `package.json` and add a `CHANGELOG.md` entry for each release, then tag `vX.Y.Z` and create a GitHub release.
- Deploy: once published, other devices install `git:github.com/zerodice0/pi-power-mode` like the other pi-* packages and update with `pi update --extensions`. Do not copy the file into `~/.pi/agent/extensions/`, which would load a second `/powermode`.

## Known gaps

- Fullscreen (alt-screen) pi with the kitty path is unverified: the renderer there re-places all images when an image row changes, so the 30 fps animation may flicker or be slow. Check it on a screen before relying on it; the fallback is `PI_POWERMODE_RENDER=char`.
- It replaces the editor, so it cannot coexist with another extension that does.
- The kitty path is verified only by its emitted sequences, not by pixels, outside a kitty-capable terminal.
