# Changelog

## [0.1.0] - 2026-12-04

First release as its own package, moved out of a single-file extension prototype.

- Particles fly from the cursor while typing or deleting in the editor: pixel dots drawn under the text when kitty graphics are available, characters otherwise (tmux, other terminals, `PI_POWERMODE_RENDER=char`).
- `/powermode on|off|status`, state in `power-mode.json` in pi's agent directory.
- A two-column character (Hangul, CJK) is never covered by a particle on its right half; the cursor protection covers the cursor character's width.
- An editor that is no longer on screen stops its animation timer.
- Mouse clicks in fullscreen pi are mapped through the blank row above the editor and the shake margin.
- New `/powermode shake on|off` and `shake` config value (default off): the editor's top and bottom border shake sideways by up to 2 columns for 4 frames per keystroke while the text rows stay put. The editor is drawn 2 columns narrower per side only while shake is on.
- `PI_POWERMODE_CONFIG` overrides the config file path.
