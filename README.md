# pi-power-mode

Power Mode for [pi](https://pi.dev)'s input box: typing or deleting makes particles fly from the cursor,
like VS Code's Power Mode. The effect stays inside the editor and the row above it.

- With kitty graphics (kitty, Ghostty, WezTerm, ...) the particles are pixel dots in one small transparent PNG,
  drawn under the text (z-index -1), so typed characters always stay on top.
- Everywhere else, and always inside tmux, the particles are characters (`* + • · x o`).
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
| `/powermode status` | Show the current state: `Power Mode: on, shake: off`. |
| `/powermode shake on` / `off` | Turn the border shake on or off. `/powermode shake` alone toggles it. |

State is saved in `power-mode.json` in pi's agent directory (`~/.pi/agent` by default):

```json
{ "enabled": true, "shake": false }
```

A missing file or field means `enabled: true`, `shake: false`.

## Shake

While shake is on, the editor is drawn 2 columns narrower on each side. Each keystroke moves only the top and
bottom border rows, by up to 2 columns left or right over 4 frames; the rows with your text never move.
With shake off the editor uses the full width, as without this extension.

Particles and dots are placed from the cursor's position in the final frame, so they follow the text rows and
are not thrown off by the border offset. Mouse clicks inside the editor (fullscreen pi) are mapped back through the
blank row above the editor and the shake margin.

## Limitations

- Power Mode replaces pi's input editor. It cannot be combined with another extension that replaces the editor (a vim mode, for example): whichever calls `setEditorComponent` last wins.
- Not verified: the kitty pixel path in fullscreen (alt-screen) pi. There pi's renderer re-places every image on screen whenever an image row changes, which may flicker or cost frames at 30 fps. If it does, set `PI_POWERMODE_RENDER=char`. The pictures of the kitty path were also never seen outside a kitty-capable terminal.

## Environment

| Variable | Effect |
| --- | --- |
| `PI_POWERMODE_RENDER=char\|kitty` | Force the character path or the kitty path. Without it, kitty is used when pi reports kitty image support and pi is not inside tmux. |
| `PI_POWERMODE_CONFIG` | Path of the config file instead of `power-mode.json` in pi's agent directory. |

## Development

```bash
npm run check   # tsc against the installed pi's own packages
npm test        # config and shake layout tests
pi --no-session -ne -e /path/to/pi-power-mode
```

`-ne` skips other extensions, so an older Power Mode installed elsewhere does not clash with this one.

## License

MIT
