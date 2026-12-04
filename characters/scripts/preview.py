#!/usr/bin/env python3
"""Build previews (GIF, contact sheets, comparison, terminal mockup) from the
dot-map .ts modules. Needs python3 + Pillow only.

    python3 scripts/preview.py            # all characters
    python3 scripts/preview.py bun        # one character
"""
import json
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..'))
PREV = os.path.join(ROOT, 'preview')
NAMES = ['kidori', 'bun', 'boxbot', 'jelly']
STATE_ORDER = ['idle', 'dance', 'jump', 'collapse']
# frame delay in ms per state (normal speed); last frame of one-shots holds longer
DELAYS = {
    'idle': [500, 500],
    'dance': [250, 250, 250, 250],  # 120 BPM, one frame per beat
    'jump': [110, 90, 110, 120, 500],
    'collapse': [160, 220, 1200],
}
DARK = (30, 30, 46, 255)
LIGHT = (245, 245, 240, 255)
MENLO = '/System/Library/Fonts/Menlo.ttc'
KR = '/System/Library/Fonts/AppleSDGothicNeo.ttc'


def load(name):
    src = open(os.path.join(ROOT, name + '.ts')).read()
    body = src[src.index('= {') + 2: src.rindex('} as const') + 1]
    return json.loads(body)


def hex_rgba(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4)) + (255,)


def frame_image(rows, pal, scale=1):
    n = len(rows)
    im = Image.new('RGBA', (len(rows[0]), n), (0, 0, 0, 0))
    px = im.load()
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            if ch != '.':
                px[x, y] = hex_rgba(pal[ch])
    if scale != 1:
        im = im.resize((im.width * scale, im.height * scale), Image.NEAREST)
    return im


def variants(ch):
    return {24: ch['states'], 16: ch['small']['states']}


def font(path, size, idx=0):
    try:
        return ImageFont.truetype(path, size, index=idx)
    except Exception:
        return ImageFont.load_default()


def make_gifs(name, ch):
    pal = ch['palette']
    for size, states in variants(ch).items():
        scale = 8 if size == 24 else 12  # both end up 192px
        suffix = '' if size == 24 else '-16'
        for st in STATE_ORDER:
            frames = states[st]
            seq = list(frames)
            if st == 'jump':
                seq.append(states['idle'][0])
            imgs = []
            for rows in seq:
                s = frame_image(rows, pal, scale)
                w = Image.new('RGBA', (s.width * 2, s.height), DARK)
                w.paste(Image.new('RGBA', (s.width, s.height), LIGHT), (s.width, 0))
                w.alpha_composite(s, (0, 0))
                w.alpha_composite(s, (s.width, 0))
                imgs.append(w.convert('RGB'))
            imgs[0].save(os.path.join(PREV, f'{name}-{st}{suffix}.gif'), save_all=True,
                         append_images=imgs[1:], duration=DELAYS[st][:len(imgs)], loop=0, disposal=2)


def contact_sheet(name, ch, bg, tag):
    pal = ch['palette']
    lab = font(MENLO, 14)
    fg = (230, 230, 230) if bg == DARK else (40, 40, 40)
    cell, pad, left, top = 24 * 8, 12, 150, 34
    rows_spec = []
    for size, states in variants(ch).items():
        for st in STATE_ORDER:
            rows_spec.append((size, st, states[st]))
    # 24px block uses scale 8; 16px block scale 8 (shows true relative size)
    maxc = 4
    h24 = 4 * (cell + pad)
    h16 = 4 * (16 * 8 + pad)
    W = left + maxc * (cell + pad) + pad
    H = top + h24 + h16 + 40
    im = Image.new('RGBA', (W, H), bg)
    d = ImageDraw.Draw(im)
    d.text((pad, 8), f'{name}  24x24 (top), 16x16 (bottom), 8x nearest', font=lab, fill=fg)
    y = top
    for size, st, frames in rows_spec:
        c = size * 8
        d.text((pad, y + c // 2 - 8), f'{size}px {st}', font=lab, fill=fg)
        for i, rows in enumerate(frames):
            x = left + i * (cell + pad)
            d.rectangle([x, y, x + c - 1, y + c - 1], outline=(128, 128, 128, 90))
            im.alpha_composite(frame_image(rows, pal, 8), (x, y))
            d.text((x + 2, y + c + 0), str(i), font=font(MENLO, 11), fill=fg)
        y += c + pad + (2 if size == 24 else 0)
    im.convert('RGB').save(os.path.join(PREV, f'{name}-sheet-{tag}.png'))


def compare(chars):
    lab = font(MENLO, 13)
    scale, pad, left = 5, 8, 90
    seq = [('idle', 0), ('idle', 1)] + [('dance', i) for i in range(4)] + \
          [('jump', i) for i in range(4)] + [('collapse', i) for i in range(3)]
    cw = 24 * scale + pad
    W = left + len(seq) * cw + 20 + 16 * scale + 20
    panel_h = 4 * (24 * scale + pad) + 24
    im = Image.new('RGBA', (W, panel_h * 2 + 6), DARK)
    for pi, bg in enumerate((DARK, LIGHT)):
        oy = pi * (panel_h + 6)
        d = ImageDraw.Draw(im)
        d.rectangle([0, oy, W, oy + panel_h], fill=bg)
        fg = (230, 230, 230) if bg == DARK else (40, 40, 40)
        for j, (st, i) in enumerate(seq):
            d.text((left + j * cw, oy + 4), f'{st[:4]}{i}', font=font(MENLO, 10), fill=fg)
        d.text((left + len(seq) * cw + 20, oy + 4), '16px idle', font=font(MENLO, 10), fill=fg)
        for r, (name, ch) in enumerate(chars):
            y = oy + 20 + r * (24 * scale + pad)
            d.text((6, y + 24 * scale // 2 - 8), name, font=lab, fill=fg)
            for j, (st, i) in enumerate(seq):
                im.alpha_composite(frame_image(ch['states'][st][i], ch['palette'], scale), (left + j * cw, y))
            im.alpha_composite(frame_image(ch['small']['states']['idle'][0], ch['palette'], scale),
                               (left + len(seq) * cw + 20, y + (24 - 16) * scale))
    im.convert('RGB').save(os.path.join(PREV, 'compare-all.png'))


THEMES = {
    'dark': dict(bg=(24, 24, 30), fg=(235, 235, 235), dim=(110, 110, 125), ok=(150, 200, 160),
                 border=(120, 120, 150), gap=(10, 10, 12)),
    'light': dict(bg=(250, 250, 247), fg=(30, 30, 36), dim=(125, 125, 135), ok=(40, 120, 70),
                  border=(150, 150, 170), gap=(205, 205, 200)),
}
OUTPUT_LINES = ['● assistant: patched src/index.ts and added a test',
                '  tests: 12 passed, 0 failed (1.8s)',
                '  next: update the changelog and open the PR',
                '  note: the cache key now includes the locale']


def mockup(chars, theme='dark', busy=False, name='mockup-terminal.png'):
    """Terminal look-alike: 9x18 px cells shown at 3x, sprite drawn at 2x its
    native size (kitty path: 24px canvas -> 48px, about 2.7 text lines).
    busy=True shows the extension layout: conversation output on top, then
    blank lines reserved for the sprite, then the input box (pushed down), so
    the sprite never covers output text and stands on the input border."""
    T = THEMES[theme]
    M = 3
    cw, chh = 9 * M, 18 * M
    reserve = 3  # blank lines the extension adds above the input box: ceil(48px / 18px)
    cols = 34
    rows = len(OUTPUT_LINES) + reserve + 3 if busy else 8
    f = font(MENLO, int(cw / 0.602))
    pw, ph = cols * cw, rows * chh
    out = Image.new('RGB', (pw * 2 + 12, ph * 2 + 12), T['gap'])
    texts = ['hello wor', 'fix the bug', 'ls -la', 'npm test']
    for idx, (cname, ch) in enumerate(chars):
        im = Image.new('RGBA', (pw, ph), T['bg'] + (255,))
        d = ImageDraw.Draw(im)
        top_line = rows - 3  # border row; with busy=True the output ends reserve lines above it
        lines = OUTPUT_LINES if busy else OUTPUT_LINES[:2]
        first = 0
        for k, t in enumerate(lines):
            d.text((cw, (first + k) * chh), t[:cols - 2], font=f, fill=T['ok'] if k == 0 else T['dim'])
        d.text((0, top_line * chh), '─' * cols, font=f, fill=T['border'])
        d.text((0, (top_line + 1) * chh), '> ' + texts[idx] + '▌', font=f, fill=T['fg'])
        d.text((0, (top_line + 2) * chh), '─' * cols, font=f, fill=T['border'])
        spr = frame_image(ch['states']['dance'][(0, 2, 0, 2)[idx]], ch['palette'], 2 * M)
        # stand on the last typed char: cell index = 2 + len(text) - 1
        cell = 2 + len(texts[idx]) - 1
        cx = cell * cw + cw // 2
        feet_y = top_line * chh + chh // 2  # the border line is drawn at mid-cell
        im.alpha_composite(spr, (cx - spr.width // 2, feet_y - spr.height))
        d.text((pw - (len(cname) + 1) * cw, (top_line + 1) * chh), cname, font=f, fill=T['dim'])
        out.paste(im.convert('RGB'), ((idx % 2) * (pw + 12), (idx // 2) * (ph + 12)))
    out.save(os.path.join(PREV, name))


def kidori_vs_original(ch):
    ref = os.path.join(ROOT, 'ref', 'idle-front-rig.webp')
    if not os.path.exists(ref):
        return
    o = Image.open(ref).convert('RGBA').crop((0, 0, 192, 256))
    o = o.crop(o.getbbox())
    h = 24 * 8
    o = o.resize((round(o.width * h / o.height), h), Image.LANCZOS)
    spr = frame_image(ch['states']['idle'][0], ch['palette'], 8)
    spr16 = frame_image(ch['small']['states']['idle'][0], ch['palette'], 8)
    W = o.width + spr.width + spr16.width + 80
    im = Image.new('RGBA', (W, h + 40), LIGHT)
    d = ImageDraw.Draw(im)
    f = font(MENLO, 13)
    im.alpha_composite(o, (20, 30))
    im.alpha_composite(spr, (o.width + 40, 30))
    im.alpha_composite(spr16, (o.width + spr.width + 60, 30 + 8 * 8))
    for x, t in ((20, 'original'), (o.width + 40, 'dot 24px'),
                 (o.width + spr.width + 60, 'dot 16px')):
        d.text((x, 8), t, font=f, fill=(40, 40, 40))
    im.convert('RGB').save(os.path.join(PREV, 'kidori-vs-original.png'))



def seq_for(states, st):
    seq = list(states[st])
    if st == 'jump':
        seq.append(states['idle'][0])
    return seq, DELAYS[st][:len(seq)]


def strip(name, ch, sts, fname):
    """Every frame of the given states side by side, with index and delay,
    on a dark and a light background (24px sprites at 6x)."""
    pal = ch['palette']
    sc, pad, left, labh = 6, 8, 96, 16
    cell = 24 * sc
    maxn = max(len(seq_for(ch['states'], st)[0]) for st in sts)
    W = left + maxn * (cell + pad) + pad
    rowh = labh + 2 * cell + pad
    im = Image.new('RGB', (W, 26 + len(sts) * rowh), (60, 60, 66))
    d = ImageDraw.Draw(im)
    f, f2 = font(MENLO, 13), font(MENLO, 11)
    d.text((8, 5), f'{name}  frames at 6x, delay in ms (one-shot states hold the last frame)', font=f2, fill=(230, 230, 230))
    for r, st in enumerate(sts):
        seq, delays = seq_for(ch['states'], st)
        y0 = 26 + r * rowh
        d.text((8, y0 + labh + cell - 8), st, font=f, fill=(255, 255, 255))
        for i, rows in enumerate(seq):
            x = left + i * (cell + pad)
            hold = ' (idle0)' if st == 'jump' and i == len(seq) - 1 else ''
            d.text((x, y0), f'#{i} {delays[i]}ms{hold}', font=f2, fill=(230, 230, 230))
            for k, bg in enumerate((DARK, LIGHT)):
                tile = Image.new('RGBA', (cell, cell), bg)
                tile.alpha_composite(frame_image(rows, pal, sc))
                im.paste(tile.convert('RGB'), (x, y0 + labh + k * cell))
    im.save(os.path.join(PREV, fname))


def make_strips(name, ch):
    strip(name, ch, STATE_ORDER, f'{name}-strip-all.png')
    for st in STATE_ORDER:
        strip(name, ch, [st], f'{name}-{st}-strip.png')


def make_video(chars, fname='all-characters.mp4', seconds=12, fps=50):
    """4 characters x 4 states side by side, normal speed, looping content.
    Each cell shows the dot map on dark (left) and light (right) backgrounds.
    Periods: idle/dance 1 s, jump 1.5 s, collapse 2.4 s (last frame held)."""
    import shutil
    import subprocess
    if not shutil.which('ffmpeg'):
        print('ffmpeg not found, video skipped')
        return
    sc = 6
    cell = 24 * sc
    labw, labh = 72, 34
    W = labw + len(chars) * (2 * cell + 8)
    H = labh + len(STATE_ORDER) * (cell + 6)
    W, H = W + W % 2, H + H % 2
    period = {'idle': 1000, 'dance': 1000, 'jump': 1500, 'collapse': 2400}
    f, f2 = font(MENLO, 13), font(MENLO, 11)
    pre = {}
    for n, ch in chars:
        for st in STATE_ORDER:
            seq, delays = seq_for(ch['states'], st)
            imgs = []
            for rows in seq:
                t = Image.new('RGBA', (2 * cell, cell), DARK)
                t.paste(Image.new('RGBA', (cell, cell), LIGHT), (cell, 0))
                spr = frame_image(rows, ch['palette'], sc)
                t.alpha_composite(spr, (0, 0))
                t.alpha_composite(spr, (cell, 0))
                imgs.append(t.convert('RGB'))
            pre[(n, st)] = (imgs, delays)

    def index_at(delays, ms):
        acc = 0
        for i, dl in enumerate(delays):
            acc += dl
            if ms < acc:
                return i
        return len(delays) - 1

    base = Image.new('RGB', (W, H), (46, 46, 52))
    d = ImageDraw.Draw(base)
    for c, (n, _) in enumerate(chars):
        d.text((labw + c * (2 * cell + 8) + 4, 8), n, font=f, fill=(255, 255, 255))
    for r, st in enumerate(STATE_ORDER):
        d.text((6, labh + r * (cell + 6) + cell // 2 - 8), st, font=f, fill=(255, 255, 255))
    out = os.path.join(PREV, fname)
    cmd = ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}',
           '-r', str(fps), '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '14', '-movflags', '+faststart', out]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    cache = {}
    for k in range(seconds * fps):
        ms = k * 1000 // fps
        keys = tuple(index_at(pre[(n, st)][1], ms % period[st]) for st in STATE_ORDER for n, _ in chars)
        if keys not in cache:
            fr = base.copy()
            j = 0
            for r, st in enumerate(STATE_ORDER):
                for c, (n, _) in enumerate(chars):
                    fr.paste(pre[(n, st)][0][keys[j]], (labw + c * (2 * cell + 8), labh + r * (cell + 6)))
                    j += 1
            cache[keys] = fr.tobytes()
        proc.stdin.write(cache[keys])
    proc.stdin.close()
    proc.wait()
    print('video', out)


def main():
    os.makedirs(PREV, exist_ok=True)
    names = sys.argv[1:] or NAMES
    chars = []
    for n in NAMES:
        ch = load(n)
        chars.append((n, ch))
        if n in names:
            make_gifs(n, ch)
            make_strips(n, ch)
            contact_sheet(n, ch, DARK, 'dark')
            contact_sheet(n, ch, LIGHT, 'light')
    compare(chars)
    kidori_vs_original(chars[0][1])
    mockup(chars, 'dark', False, 'mockup-terminal.png')
    mockup(chars, 'light', False, 'mockup-terminal-light.png')
    mockup(chars, 'dark', True, 'mockup-standing-dark.png')
    mockup(chars, 'light', True, 'mockup-standing-light.png')
    if not sys.argv[1:]:
        make_video(chars)
    print('previews written to', PREV)


if __name__ == '__main__':
    main()
