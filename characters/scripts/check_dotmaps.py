#!/usr/bin/env python3
"""Quality checks on the generated dot maps (24px and 16px). Exit code 1 on any ERROR.

  - nothing touches row 0, column 0 or the last column (the last row is the
    ground line and may only hold outline pixels)
  - no enclosed transparent holes inside a silhouette
  - the outline is 1px: at most 4 2x2 blocks of outline colour per frame
  (16px findings are reported as warnings only; the 16px set was not reworked)
  - inside a state every frame uses the same number of body colours (+-1 for
    eye highlights) and idle frames keep the same silhouette size and outline
    ratio, so the loop does not flicker
  - jump/dance frames keep their feet or body within the canvas (same rules)

    python3 scripts/check_dotmaps.py
"""
import json
import os
import re
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
NAMES = ['kidori', 'bun', 'boxbot', 'jelly']
EFFECT = set('xyuk')


def load(n):
    s = open(os.path.join(ROOT, n + '.ts')).read()
    return json.loads(re.search(r'= (\{.*\}) as const', s, re.S).group(1))


def holes(rows):
    n = len(rows)
    seen, stack = set(), []
    for i in range(n):
        for p in ((i, 0), (i, n - 1), (0, i), (n - 1, i)):
            stack.append(p)
    while stack:
        x, y = stack.pop()
        if (x, y) in seen or not (0 <= x < n and 0 <= y < n) or rows[y][x] not in '.xu':
            continue
        seen.add((x, y))
        stack += [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)]
    return [(x, y) for y in range(n) for x in range(n) if rows[y][x] == '.' and (x, y) not in seen]


def stats(rows):
    n = len(rows)
    pts = [(x, y) for y in range(n) for x in range(n) if rows[y][x] != '.' and rows[y][x] not in EFFECT]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    outl = sum(1 for x, y in pts if rows[y][x] == 'o')
    return dict(w=max(xs) - min(xs) + 1, h=max(ys) - min(ys) + 1, top=min(ys), area=len(pts),
                outline=outl / len(pts), colors=len({rows[y][x] for x, y in pts}))


def main():
    errors, warns = [], []
    E24 = errors
    for name in NAMES:
        m = load(name)
        for label, size, states in (('24', m['size'], m['states']), ('16', m['small']['size'], m['small']['states'])):
            small = size != 24
            for st, frames in states.items():
                sts = []
                for i, rows in enumerate(frames):
                    tag = f'{name} {label}px {st}[{i}]'
                    errors = warns if small else E24
                    n = len(rows)
                    for y, r in enumerate(rows):
                        for x, c in enumerate(r):
                            if c == '.':
                                continue
                            if y == 0 or x == 0 or x == n - 1:
                                errors.append(f'{tag}: pixel on canvas edge at ({x},{y})')
                                break
                        else:
                            continue
                        break
                    last = rows[-1]
                    if set(last) - {'.', 'o'}:
                        errors.append(f'{tag}: last row holds non-outline pixels: {last}')
                    for x, y in holes(rows):
                        errors.append(f'{tag}: enclosed transparent hole at ({x},{y})')
                        break
                    thick = [(x, y) for y in range(n - 1) for x in range(n - 1)
                             if rows[y][x] == rows[y][x + 1] == rows[y + 1][x] == rows[y + 1][x + 1] == 'o']
                    if len(thick) > 4:  # a few 2x2 joints (limb meets body) are normal
                        errors.append(f'{tag}: outline thicker than 1px in {len(thick)} places, e.g. {thick[0]}')
                    sts.append(stats(rows))
                if len(sts) > 1:
                    cs = [s['colors'] for s in sts]
                    if max(cs) - min(cs) > (2 if st == 'collapse' else 1):
                        errors.append(f'{name} {label}px {st}: body colour count varies {cs}')
                    if st == 'idle':
                        a, b = sts
                        if abs(a['w'] - b['w']) > 2 or abs(a['top'] - b['top']) > 1 or abs(a['h'] - b['h']) > 2:
                            errors.append(
                                f'{name} {label}px idle: silhouette jumps (w {a["w"]}/{b["w"]}, top {a["top"]}/{b["top"]}, h {a["h"]}/{b["h"]})')
                        if abs(a['area'] - b['area']) / a['area'] > 0.10:
                            errors.append(
                                f'{name} {label}px idle: area changes {a["area"]}->{b["area"]}')
                        if abs(a['outline'] - b['outline']) > 0.04:
                            errors.append(f'{name} {label}px idle: outline ratio changes')
                    ratios = [s['outline'] for s in sts]
                    if max(ratios) - min(ratios) > 0.12:
                        errors.append(
                            f'{name} {label}px {st}: outline ratio varies {[round(r, 2) for r in ratios]}')
    errors = E24
    for w in warns:
        print('WARN ', w)
    for e in errors:
        print('ERROR', e)
    print(f'check_dotmaps: {len(errors)} errors, {len(warns)} warnings (16px problems are warnings only)')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
