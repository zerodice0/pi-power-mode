#!/usr/bin/env python3
"""Pull frames out of preview/all-characters.mp4 with ffmpeg and tile them into
preview/motion-check.png (4 characters x 4 states). For every state the strip
holds the frame just after each transition (+20ms), the frame just before the
loop boundary (-20ms) and the first frame after it (+20ms), so the real timing
and the loop seam can be reviewed without playing the video.

    python3 scripts/motion_check.py
"""
import os
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(__file__))
import preview as pv  # noqa: E402

VIDEO = os.path.join(pv.PREV, 'all-characters.mp4')
OUT = os.path.join(pv.PREV, 'motion-check.png')
PERIOD = {'idle': 1000, 'dance': 1000, 'jump': 1500, 'collapse': 2400}
LABW, LABH, CELL = 72, 34, 144  # must match make_video() in preview.py


def samples(state):
    delays = pv.DELAYS[state]
    acc, out = 0, []
    for i, d in enumerate(delays):
        out.append((acc + 20, f'#{i} +20ms'))
        acc += d
    out.append((PERIOD[state] - 20, 'loop end -20ms'))
    out.append((PERIOD[state] + 20, 'loop start +20ms'))
    return out


def grab(tmp, ms):
    path = os.path.join(tmp, f'f{ms}.png')
    if not os.path.exists(path):
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-ss', f'{ms / 1000:.3f}', '-i', VIDEO,
                        '-frames:v', '1', path], check=True)
    return Image.open(path).convert('RGB')


def main():
    if not os.path.exists(VIDEO):
        sys.exit('run scripts/preview.py first (all-characters.mp4 missing)')
    names = pv.NAMES
    tile_w, tile_h = 2 * CELL * 3 // 4, CELL * 3 // 4
    cols = max(len(samples(s)) for s in pv.STATE_ORDER)
    left, head, pad = 120, 28, 4
    W = left + cols * (tile_w + pad)
    H = head + len(names) * len(pv.STATE_ORDER) * (tile_h + 16 + pad)
    im = Image.new('RGB', (W, H), (46, 46, 52))
    d = ImageDraw.Draw(im)
    f, f2 = pv.font(pv.MENLO, 12), pv.font(pv.MENLO, 10)
    d.text((6, 6), 'frames cut from all-characters.mp4 (50fps); each tile: dark | light background', font=f2, fill=(230, 230, 230))
    with tempfile.TemporaryDirectory() as tmp:
        row = 0
        for ci, name in enumerate(names):
            for ri, st in enumerate(pv.STATE_ORDER):
                y0 = head + row * (tile_h + 16 + pad)
                d.text((6, y0 + tile_h // 2), f'{name}\n{st}', font=f, fill=(255, 255, 255))
                for k, (ms, label) in enumerate(samples(st)):
                    frame = grab(tmp, ms)
                    x = LABW + ci * (2 * CELL + 8)
                    y = LABH + ri * (CELL + 6)
                    tile = frame.crop((x, y, x + 2 * CELL, y + CELL)).resize((tile_w, tile_h), Image.LANCZOS)
                    xx = left + k * (tile_w + pad)
                    im.paste(tile, (xx, y0 + 14))
                    d.text((xx, y0), f'{ms / 1000:.2f}s {label}', font=f2, fill=(230, 230, 230))
                row += 1
    im.save(OUT)
    print('motion check', OUT, im.size)


if __name__ == '__main__':
    main()
