# Changelog

## [0.4.3] - 2026-12-23

- omp in kitty, Ghostty and herdr: Power Mode draws its pictures in short idle slices after a start instead of during your first keys, and keeps them when the terminal is resized or redrawn. The first keystroke and the particle updates after it now need less work from Power Mode.

## [0.4.2] - 2026-12-23

- omp: typing no longer stops omp 19.7.0 with an error when kitty graphics are in use. omp versions without the needed terminal driver call now redraw the particles for each frame, as in 0.3.1.

## [0.4.1] - 2026-12-23

- omp in herdr: typed characters are held up less by particle pictures after a start, a workspace switch or a resize. omp now sends about 14 KB of pixels with the first key instead of about 3 MB, and the rest follows between keys in smaller pages. Particles, their paths and their timing are unchanged.

## [0.4.0] - 2026-12-22

- omp: typing no longer makes omp redraw its screen for every particle frame. kitty and Ghostty 1.4 or newer play the particles and the character themselves. herdr 0.9.5 or newer gets small position updates instead of the same pixels again. The optional border shake still redraws while it runs. At 12 keys per second, the CPU time Power Mode adds per key fell about 20 times in kitty and 2.4 times in herdr, with at least as many dots and picture changes as before.
- omp: `OMP_POWERMODE_PLAYBACK=animate|crop|repaint` overrides how the pictures are played.
- omp: turning Power Mode off now removes its pictures from the terminal. The cleanup previously never reached it.
- Other terminals, text particles and pi work as before.

## [0.3.1] - 2026-12-22

- omp: text particles no longer remove the color of the border and text to their right.
- Custom images: short interlaced GIF frames keep all their rows, APNG frames that restore the previous picture no longer bring back pixels that were already cleared, and blending translucent WebP frames no longer darkens colors slightly.
- Particles cost less to draw, both as text and as Kitty images. Moving the character along the line no longer encodes its picture again in omp.
- Power Mode starts faster with a built-in character, because the image decoders load only when a custom image is used. Custom images also decode somewhat faster.

## [0.3.0] - 2026-12-15

- Added an omp terminal extension in the same package. Use the same `/powermode` commands, characters, custom images and typing effects with separate settings for pi and omp.
- The omp composer keeps its own editing and completion behavior. Shake temporarily switches to horizontal rules so that only the borders move.

## [0.2.5] - 2026-12-13

- Custom images now have stricter checks on file size, frame counts, frame bounds and PNG decompression before large allocations. Switching characters or ending a session stops pending image work at the next cancellation point.
- GIF and WebP compositing use fewer copies, PNG filters run faster, and Kitty particles draw directly into PNG scanlines. Invalid terminal cell sizes and oversized particle images no longer trigger large allocations.
- Settings are saved atomically. Power Mode accepts UTF-8 JSON with a BOM and leaves invalid, read-only or oversized files untouched. If saving fails, the change still applies to the current session and a warning explains why it was not saved.
- Notifications strip terminal control sequences from file names and errors.

## [0.2.4] - 2026-12-09

- Inside herdr (`TERM_PROGRAM=herdr`) particles update every 50 ms instead of 33 ms. herdr sends every particle
  frame to its remote clients as uncompressed pixels, so this cuts that traffic by about a third. Particles keep
  the same speed, arc and lifetime; the shake of the borders lasts a little longer.

## [0.2.3] - 2026-12-05

- The character is drawn at half its former size without changing the dot art. On a 9x18 px terminal cell,
  the built-in sprite is 24 px tall and uses one blank line above the input box instead of three.
- Custom image characters shrink the same way: they are fitted into 20 px instead of 40 px on a 9x18 px cell.
- With the character shown, particles have one blank line to fly into instead of three.

## [0.2.2] - 2026-12-05

- kidori wears a plain red scarf, knotted on the viewer's right, in every pose. Its three head feathers join the head with rounder edges and the beak ends bluntly; body, colours, poses and timing are unchanged.
- kidori keeps its default open eyes while dancing and jumping instead of smiling; collapse still shows dizzy and pained eyes.
- kidori's 24 px frames are drawn by hand in `characters/sources/kidori.txt`, which the generator reads.

## [0.2.1] - 2026-12-05

- Kitty particle dots now draw directly in the terminal instead of inside pi's frame, so a particle frame no longer makes fullscreen pi repaint every row and re-send the character. Typing 15 characters a second for 5 seconds in a 120x40 fullscreen pi now writes about 900 KiB instead of 2 MiB and clears 3,881 rows instead of 9,840.
- Dots are uploaded at most about once per 33 ms particle frame, also while the agent streams output and pi renders often.
- Dots can vanish for one frame when pi repaints images, and are not drawn while an overlay or a fullscreen text selection is shown or the sky rows are cropped.

## [0.2.0] - 2026-12-04

- A dancing dot-art character stands on the editor's top border on the kitty path. Four built-in characters: `kidori` (default), `bun`, `boxbot`, `jelly`. The 24 px dot maps are drawn at 2x as a transparent PNG with an image id of their own.
- Poses: typing and the agent working dance, a finished run jumps once, an error collapses for 2 seconds, otherwise idle.
- `/powermode character <name|file|default|off>`; the choice is saved as `character` in `power-mode.json` and shown by `/powermode status`.
- Custom characters from a GIF, APNG, animated WebP or still PNG/WebP, decoded without native modules (omggif and upng-js in JavaScript, node-webpmux through WebAssembly) and yielding to the event loop between frames. Limits: 20 MB, 120 frames, 4M pixels per frame, 16M in total, checked from the file headers and again on the decoded result; a WebP frame that does not fit its canvas is refused. WebP frame offsets are doubled, as the format stores them halved. A file that cannot be read falls back to kidori with a warning.
- The blank line above the editor grows to the character's height (3 lines for a 9x18 px cell) while the character is drawn; on the character path (tmux, no image support, `PI_POWERMODE_RENDER=char`) the character is hidden and the line stays one line.
- In fullscreen pi the idle pose is one fixed frame, so an idle screen is not repainted twice a second.
- Mouse clicks are mapped through the actual number of blank lines above the editor.
- `characters/` holds the dot-map sources and the scripts that regenerate, check and preview them; previews are not committed or published.
- Tests moved to `test/` and cover dot maps, image decoding and limits, state timing, line count and alignment.

## [0.1.0] - 2026-12-04

First release as its own package, moved out of a single-file extension prototype.

- Particles fly from the cursor while typing or deleting in the editor: pixel dots drawn under the text when kitty graphics are available, characters otherwise (tmux, other terminals, `PI_POWERMODE_RENDER=char`).
- `/powermode on|off|status`, state in `power-mode.json` in pi's agent directory.
- A two-column character (Hangul, CJK) is never covered by a particle on its right half; the cursor protection covers the cursor character's width.
- An editor that is no longer on screen stops its animation timer.
- Mouse clicks in fullscreen pi are mapped through the blank row above the editor and the shake margin.
- New `/powermode shake on|off` and `shake` config value (default off): the editor's top and bottom border shake sideways by up to 2 columns for 4 frames per keystroke while the text rows stay put. The editor is drawn 2 columns narrower per side only while shake is on.
- `PI_POWERMODE_CONFIG` overrides the config file path.
