# pi-power-mode

Power Mode for [pi](https://pi.dev)'s input box: typing or deleting makes particles fly from the cursor,
like VS Code's Power Mode, and a small dot-art character dances above the box. The effects stay inside the
editor and the lines above it.

- With kitty graphics (kitty, Ghostty, WezTerm, ...) the particles are pixel dots in one small transparent PNG.
  They are sent directly to the terminal under the text (z-index -1), so typed characters stay on top and pi
  does not have to repaint for every particle tick.
- Everywhere else, and always inside tmux, the particles are characters (`* + • · x o`).
- With kitty graphics a dot-art character (four to choose from, or your own GIF, APNG or WebP) stands on the
  box's top border, above the last typed character. It dances while you type or the agent works, jumps when a
  response is finished and collapses when a turn fails. Where images are not available the character is hidden.
- Optional shake: the editor's top and bottom border slide sideways while you type. Off by default.

## Install

```bash
pi install git:github.com/zerodice0/pi-power-mode
```

Or try it for one run: `pi -e git:github.com/zerodice0/pi-power-mode`. TUI mode only.

## Commands

| Command | Action |
| --- | --- |
| `/powermode` | Toggle Power Mode. |
| `/powermode on` / `off` | Turn the effect on or off (replaces pi's editor with the Power Mode editor, or restores it). |
| `/powermode status` | Show the current state: `Power Mode: on, shake: off, character: kidori`. |
| `/powermode shake on` / `off` | Turn the border shake on or off. `/powermode shake` alone toggles it. |
| `/powermode character <name>` | Choose `kidori` (default), `bun`, `boxbot` or `jelly`. |
| `/powermode character <file>` | Use your own image: GIF, APNG, animated WebP or a still PNG/WebP. Relative paths start at pi's working directory, `~` works. |
| `/powermode character default` / `off` | Back to kidori / hide only the character (particles stay). |

State is saved in `power-mode.json` in pi's agent directory (`~/.pi/agent` by default):

```json
{ "enabled": true, "shake": false, "character": "kidori" }
```

`character` is a built-in name, `off`, or the absolute path of an image file. A missing file or field means
`enabled: true`, `shake: false`, `character: "kidori"`.

If the config file is unreadable, exceeds 20 MiB, or does not contain a JSON object, Power Mode uses the
defaults without overwriting the file. A read-only config still loads, but Power Mode will not replace it.
Saving requires write access to both the file and its directory. Commands still take effect in the current session. A `not saved` warning means you
need to fix the file or its permissions and run the command again to save the change.

## Characters

The four built-in characters are 24 px dot maps drawn at 1x on 9x18 px cells and 2x on 18x36 px cells.
They are the repository author's own originals:
`kidori` is the author's character (a brown kiwi bird); `bun`, `boxbot` and `jelly` were made for this package.
They are covered by the package's MIT license.

| State | When | Frames |
| --- | --- | --- |
| idle | otherwise | 2 frames, 500 ms each (one fixed frame in fullscreen pi, see Limitations) |
| dance | typing (until 600 ms after the last key), and from `agent_start` to `agent_settled` | 4 frames, 250 ms each |
| jump | `agent_settled` of a run that was not aborted and had no error | 110/90/110/120 ms, once |
| collapse | `turn_end` with `outcome: "error"` | 160 ms, 220 ms, then the last frame; held 2 s |

`turn_end` also fires for every tool-calling turn, so the jump waits for `agent_settled`, which is pi's final
end-of-run event. An aborted run (Escape) goes straight to idle.

The character uses one blank line above the editor on both 9x18 and 18x36 px cells. Other cell sizes may
need more room. It stands on the editor's top border line, centred over the cursor column, and is kept
inside the screen. When the character is not shown, the blank area stays one line.

### Your own image

`/powermode character ~/pictures/dance.gif`

- Formats: GIF, APNG, animated WebP, still PNG or WebP (detected from the file's bytes). No native modules: GIF and PNG are decoded in JavaScript, WebP through WebAssembly.
- Limits: 20 MB file, 120 frames, 4 million pixels per frame, 16 million pixels in total. Frame delays of
  10 ms or less become 100 ms, and nothing plays faster than 40 ms.
- The image is fitted into a 20 px square on 9x18 px cells (40 px on 18x36 px cells). Idle shows the first
  frame, dancing plays the animation (a still image bobs), a jump lifts the whole image and lowers it
  again, and collapse flattens it.
- Frame rectangles must fit the canvas. WebP image sizes must agree with the container, and PNG/APNG data
  must decompress to the size allowed by the image or frame header.
- If the file cannot be read, fails validation or is over a limit, a warning appears and the default character is used instead.
- Only use images you have the rights to. The package does not check where your image comes from.

## Shake

While shake is on, the editor is drawn 2 columns narrower on each side. Each keystroke moves only the top and
bottom border rows, by up to 2 columns left or right over 4 frames; the rows with your text never move.
With shake off the editor uses the full width, as without this extension.

Particles and dots are placed from the cursor's position in the final frame, so they follow the text rows and
are not thrown off by the border offset. Mouse clicks inside the editor (fullscreen pi) are mapped back through the
blank row above the editor and the shake margin.

## Limitations

- Power Mode replaces pi's input editor. It cannot be combined with another extension that replaces the editor (a vim mode, for example): whichever calls `setEditorComponent` last wins.
- The kitty pixel path has been checked in a headless terminal, not on screen. Dots can vanish for one frame when pi repaints images, especially in fullscreen (the default). If it flickers, set `PI_POWERMODE_RENDER=char`.
- In fullscreen pi the idle character is one fixed frame, so an idle screen is not repainted. Dancing, jumping and collapsing still repaint it; dots animate separately.

## Environment

| Variable | Effect |
| --- | --- |
| `PI_POWERMODE_RENDER=char\|kitty` | Force the character path or the kitty path. Without it, kitty is used when pi reports kitty image support and pi is not inside tmux. |
| `PI_POWERMODE_CONFIG` | Path of the config file instead of `power-mode.json` in pi's agent directory. |

## Development

```bash
npm install     # the image decoders; a checkout run with -e does not get them from pi
npm run check   # tsc against the installed pi's own packages
npm test        # config, shake, dot maps, image decoding, motion and layout tests
pi --no-session -ne -e /path/to/pi-power-mode
```

The dot maps in `characters/` are generated; see `characters/README.md` (Korean) for how to rebuild them and
`AGENTS.md` for the maintenance notes.

`-ne` skips other extensions, so an older Power Mode installed elsewhere does not clash with this one.

## Third-party software

Installed as npm dependencies, not bundled in this repository:

| Package | License | Used for |
| --- | --- | --- |
| [omggif](https://github.com/deanm/omggif) | MIT | GIF decoding |
| [upng-js](https://github.com/photopea/UPNG.js) | MIT | APNG and PNG decoding |
| [pako](https://github.com/nodeca/pako) (dependency of upng-js) | MIT AND Zlib | inflate |
| [node-webpmux](https://github.com/ApeironTsuka/node-webpmux) | LGPL-3.0-or-later | WebP parsing; it runs libwebp as WebAssembly |

## License

MIT (this package). The dependencies above keep their own licenses.
